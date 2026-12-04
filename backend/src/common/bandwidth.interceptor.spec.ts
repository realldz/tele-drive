import { lastValueFrom, of } from 'rxjs';
import { BandwidthInterceptor } from './bandwidth.interceptor';

describe('BandwidthInterceptor (control-plane pass-through)', () => {
  it('passes requests straight through so Transfer Nodes enforce bandwidth once at byte-serving time', async () => {
    const interceptor = new BandwidthInterceptor();
    const result = await lastValueFrom(
      interceptor.intercept({} as never, {
        handle: () => of({ ok: true }),
      }),
    );

    expect(result).toEqual({ ok: true });
  });
});
