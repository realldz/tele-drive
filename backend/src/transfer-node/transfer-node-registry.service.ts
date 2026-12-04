import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import type { TransferNode } from '@prisma/client';
import type { Observable, Subscription } from 'rxjs';
import { Subject } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { TelegramBotVaultService } from './telegram-bot-vault.service';
import {
  assembleNodeConfigSnapshot,
  normalizeHeartbeatToLiveStats,
  prependAlertRingBuffer,
} from './transfer-node-snapshot.helper';
import type {
  CriticalAlertItem,
  NodeDesiredState,
  NodeRuntimeState,
  ProtoCommandResponse,
  ProtoConfigSnapshot,
  ProtoCoreCommand,
  ProtoCriticalLogAlert,
  ProtoNodeEvent,
  ProtoNodeHeartbeat,
  ProtoNodeHello,
  TransferNodeLiveStats,
} from './transfer-node.types';

export const NODE_HEARTBEAT_STALE_MS = 30_000;
const LAST_SEEN_DB_FLUSH_INTERVAL_MS = 25_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;

export interface ConnectedNodeSession {
  readonly sessionId: string;
  readonly nodeId: string;
  readonly send: (cmd: ProtoCoreCommand) => void;
  readonly close?: () => void;
  readonly connectedAt: number;
  lastHeartbeatAt: number;
  lastDbFlushAt: number;
  drainState: string;
  liveStats: TransferNodeLiveStats | null;
}

interface PendingCommandEntry {
  nodeId: string;
  resolve: (resp: ProtoCommandResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

@Injectable()
export class TransferNodeRegistryService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(TransferNodeRegistryService.name);
  private readonly sessions = new Map<string, ConnectedNodeSession>();
  private readonly pendingCommands = new Map<string, PendingCommandEntry>();
  private unsubscribeBotVault: (() => void) | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly botVault: TelegramBotVaultService,
    @Optional() private readonly settingsService?: SettingsService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  onModuleInit(): void {
    this.unsubscribeBotVault = this.botVault.onBotsChanged(async () => {
      await this.broadcastConfigSnapshot();
    });
    this.settingsService?.registerChangeListener?.(async (key) => {
      if (
        key === 'MAX_BUFFER_DISK_MB' ||
        key === 'DISPATCH_CONCURRENCY' ||
        key === 'MAX_BUFFER_FILE_SIZE'
      ) {
        await this.broadcastConfigSnapshot();
      }
    });
  }

  onModuleDestroy(): void {
    this.unsubscribeBotVault?.();
    this.unsubscribeBotVault = null;
    for (const [corrId, pending] of this.pendingCommands.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('TransferNodeRegistryService shutting down'));
      this.pendingCommands.delete(corrId);
    }
    this.sessions.clear();
  }

  bindGrpcNodeStream(
    node: TransferNode,
    events$: Observable<ProtoNodeEvent>,
  ): Observable<ProtoCoreCommand> {
    const out$ = new Subject<ProtoCoreCommand>();
    const session = this.registerSession(
      node.id,
      node.desiredState,
      (cmd) => out$.next(cmd),
      () => out$.complete(),
    );

    let sub: Subscription | null = null;
    sub = events$.subscribe({
      next: (evt) => {
        void this.handleNodeEvent(node.id, session.sessionId, evt);
      },
      error: (err: unknown) => {
        this.logger.warn(
          `Node stream error for ${node.name} (${node.id}): ${err instanceof Error ? err.message : String(err)}`,
        );
        this.unregisterSession(node.id, session.sessionId);
        out$.complete();
      },
      complete: () => {
        this.unregisterSession(node.id, session.sessionId);
        out$.complete();
        sub?.unsubscribe();
      },
    });

    void this.broadcastConfigSnapshot(node.id);
    return out$.asObservable();
  }

  registerSession(
    nodeId: string,
    initialDesiredState: string,
    send: (cmd: ProtoCoreCommand) => void,
    close?: () => void,
    nowMs: number = Date.now(),
  ): ConnectedNodeSession {
    const existing = this.sessions.get(nodeId);
    if (existing) {
      this.rejectPendingForNode(nodeId, 'Replaced by newer node stream');
      existing.close?.();
    }

    const session: ConnectedNodeSession = {
      sessionId: randomUUID(),
      nodeId,
      send,
      close,
      connectedAt: nowMs,
      lastHeartbeatAt: nowMs,
      lastDbFlushAt: 0,
      drainState: initialDesiredState || 'ACTIVE',
      liveStats: null,
    };
    this.sessions.set(nodeId, session);
    this.logger.log(
      `Transfer node registered on control stream: nodeId=${nodeId} session=${session.sessionId}`,
    );
    return session;
  }

  unregisterSession(nodeId: string, sessionId?: string): void {
    const current = this.sessions.get(nodeId);
    if (!current || (sessionId && current.sessionId !== sessionId)) return;

    this.sessions.delete(nodeId);
    this.rejectPendingForNode(nodeId, `Transfer node ${nodeId} disconnected`);
    this.logger.warn(
      `Transfer node disconnected from stream: nodeId=${nodeId}`,
    );

    void this.prisma.transferNode
      .updateMany({
        where: { id: nodeId },
        data: { disconnectedAt: new Date() },
      })
      .catch(() => {});
  }

  disconnectNode(nodeId: string, reason: string): void {
    const current = this.sessions.get(nodeId);
    if (!current) return;
    this.sessions.delete(nodeId);
    this.rejectPendingForNode(nodeId, reason);
    current.close?.();
    this.logger.log(
      `Force-closed control stream for nodeId=${nodeId}: ${reason}`,
    );
  }

  isNodeOnline(nodeId: string, nowMs: number = Date.now()): boolean {
    const session = this.sessions.get(nodeId);
    return Boolean(
      session && nowMs - session.lastHeartbeatAt <= NODE_HEARTBEAT_STALE_MS,
    );
  }

  getRuntimeState(
    nodeId: string,
    desiredState: NodeDesiredState,
    nowMs: number = Date.now(),
  ): NodeRuntimeState {
    if (!this.isNodeOnline(nodeId, nowMs)) return 'OFFLINE';
    const session = this.sessions.get(nodeId)!;
    if (session.drainState === 'DRAINED') return 'DRAINED';
    if (desiredState === 'DRAINING' || session.drainState === 'DRAINING') {
      return 'DRAINING';
    }
    if (desiredState === 'PAUSED' || session.drainState === 'PAUSED') {
      return 'PAUSED';
    }
    return 'ONLINE';
  }

  getLiveStats(
    nodeId: string,
    nowMs: number = Date.now(),
  ): TransferNodeLiveStats | null {
    return this.isNodeOnline(nodeId, nowMs)
      ? (this.sessions.get(nodeId)?.liveStats ?? null)
      : null;
  }

  getConnectedNodeIds(nowMs: number = Date.now()): string[] {
    return Array.from(this.sessions.keys()).filter((id) =>
      this.isNodeOnline(id, nowMs),
    );
  }

  pushCommand(nodeId: string, cmd: ProtoCoreCommand): boolean {
    const session = this.sessions.get(nodeId);
    if (!session || !this.isNodeOnline(nodeId)) return false;
    session.send({ ...cmd, correlationId: cmd.correlationId || randomUUID() });
    return true;
  }

  sendCommand(
    nodeId: string,
    cmd: ProtoCoreCommand,
    timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<ProtoCommandResponse> {
    const session = this.sessions.get(nodeId);
    if (!session || !this.isNodeOnline(nodeId)) {
      return Promise.reject(
        new Error(`Transfer node ${nodeId} is offline or not connected`),
      );
    }

    const correlationId = cmd.correlationId || randomUUID();
    return new Promise<ProtoCommandResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(correlationId);
        reject(
          new Error(
            `Command timed out after ${timeoutMs}ms for nodeId=${nodeId}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      this.pendingCommands.set(correlationId, {
        nodeId,
        resolve,
        reject,
        timer,
      });

      try {
        session.send({ ...cmd, correlationId });
      } catch (err) {
        clearTimeout(timer);
        this.pendingCommands.delete(correlationId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async handleNodeEvent(
    nodeId: string,
    sessionId: string,
    evt: ProtoNodeEvent,
  ): Promise<void> {
    const session = this.sessions.get(nodeId);
    if (!session || session.sessionId !== sessionId) return;

    if (evt.hello) await this.handleNodeHello(nodeId, evt.hello);
    else if (evt.heartbeat)
      await this.handleNodeHeartbeat(nodeId, evt.heartbeat);
    else if (evt.commandResponse) {
      this.handleCommandResponse(nodeId, evt.commandResponse);
    } else if (evt.criticalLogAlert) {
      await this.appendCriticalAlert(nodeId, evt.criticalLogAlert);
    } else if (evt.drained) {
      session.drainState = 'DRAINED';
      session.lastHeartbeatAt = Date.now();
      this.logger.log(`Transfer node reported DRAINED: nodeId=${nodeId}`);
    }
  }

  async handleNodeHello(nodeId: string, hello: ProtoNodeHello): Promise<void> {
    const session = this.sessions.get(nodeId);
    if (session) session.lastHeartbeatAt = Date.now();

    await this.prisma.transferNode.update({
      where: { id: nodeId },
      data: {
        hostname: hello.hostname || null,
        reportedVersion: hello.version || null,
        lastSeenAt: new Date(),
        disconnectedAt: null,
        ...(hello.publicUrl ? { publicUrl: hello.publicUrl } : {}),
      },
    });
    this.logger.log(
      `NodeHello received: nodeId=${nodeId} host=${hello.hostname ?? 'unknown'} ver=${hello.version ?? 'unknown'}`,
    );
  }

  async handleNodeHeartbeat(
    nodeId: string,
    hb: ProtoNodeHeartbeat,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const session = this.sessions.get(nodeId);
    if (!session) return;

    session.lastHeartbeatAt = nowMs;
    if (hb.drainState) session.drainState = hb.drainState;
    session.liveStats = normalizeHeartbeatToLiveStats(hb);

    if (nowMs - session.lastDbFlushAt >= LAST_SEEN_DB_FLUSH_INTERVAL_MS) {
      session.lastDbFlushAt = nowMs;
      await this.prisma.transferNode
        .updateMany({
          where: { id: nodeId },
          data: { lastSeenAt: new Date(nowMs), disconnectedAt: null },
        })
        .catch(() => {});
    }
  }

  handleCommandResponse(nodeId: string, resp: ProtoCommandResponse): boolean {
    const pending = this.pendingCommands.get(resp.correlationId);
    if (!pending || pending.nodeId !== nodeId) return false;
    clearTimeout(pending.timer);
    this.pendingCommands.delete(resp.correlationId);

    if (resp.ok) pending.resolve(resp);
    else {
      pending.reject(
        new Error(resp.error || `Remote command failed on node ${nodeId}`),
      );
    }
    return true;
  }

  async appendCriticalAlert(
    nodeId: string,
    alert: ProtoCriticalLogAlert,
  ): Promise<CriticalAlertItem[]> {
    const node = await this.prisma.transferNode.findUnique({
      where: { id: nodeId },
      select: { recentAlerts: true, name: true },
    });
    if (!node) return [];

    const entry: CriticalAlertItem = {
      timestamp: alert.timestamp || new Date().toISOString(),
      level: alert.level || 'error',
      message: alert.message || 'Unknown node error',
      ...(alert.context ? { context: alert.context } : {}),
      ...(alert.stack ? { stack: alert.stack } : {}),
    };
    const nextAlerts = prependAlertRingBuffer(node.recentAlerts, entry, 50);

    await this.prisma.transferNode.update({
      where: { id: nodeId },
      data: { recentAlerts: nextAlerts as unknown as object },
    });
    this.logger.warn(
      `Critical alert reported by node "${node.name}" (${nodeId}): [${entry.level}] ${entry.message}`,
    );
    return nextAlerts;
  }

  async buildConfigSnapshot(node: TransferNode): Promise<ProtoConfigSnapshot> {
    const bots = await this.botVault.getDecryptedActiveBots();
    return assembleNodeConfigSnapshot({
      node,
      bots,
      prisma: this.prisma,
      settingsService: this.settingsService,
      configService: this.configService,
    });
  }

  async broadcastConfigSnapshot(targetNodeId?: string): Promise<number> {
    const targetIds = targetNodeId
      ? [targetNodeId]
      : Array.from(this.sessions.keys());
    if (targetIds.length === 0) return 0;

    const nodes = await this.prisma.transferNode.findMany({
      where: { id: { in: targetIds } },
    });

    let pushed = 0;
    for (const node of nodes) {
      const session = this.sessions.get(node.id);
      if (!session) continue;
      const snapshot = await this.buildConfigSnapshot(node);
      session.send({ correlationId: randomUUID(), configSnapshot: snapshot });
      pushed++;
    }
    if (pushed > 0) {
      this.logger.log(`Pushed ConfigSnapshot to ${pushed} connected node(s)`);
    }
    return pushed;
  }

  private rejectPendingForNode(nodeId: string, message: string): void {
    for (const [corrId, pending] of this.pendingCommands.entries()) {
      if (pending.nodeId === nodeId) {
        clearTimeout(pending.timer);
        pending.reject(new Error(message));
        this.pendingCommands.delete(corrId);
      }
    }
  }
}
