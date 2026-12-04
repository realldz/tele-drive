package logquery

import (
	"encoding/json"
	"strings"
)

// ParseQueryJSON parses Core's ReadLogEntriesCmd filters_json payload, accepting either
// a JSON array of Filter objects or a JSON ReadQuery envelope object.
func ParseQueryJSON(fileName string, limit int, filtersJSON string) (ReadQuery, error) {
	q := ReadQuery{
		File:        fileName,
		Limit:       limit,
		NewestFirst: true,
	}
	trimmed := strings.TrimSpace(filtersJSON)
	if trimmed == "" {
		return q, nil
	}

	if strings.HasPrefix(trimmed, "[") {
		var filters []Filter
		if err := json.Unmarshal([]byte(trimmed), &filters); err != nil {
			return ReadQuery{}, ErrInvalidFilters
		}
		for _, f := range filters {
			if !isValidFilterField(f.Field) {
				return ReadQuery{}, ErrInvalidFilters
			}
		}
		q.Filters = filters
		return q, nil
	}

	var raw struct {
		Level       string   `json:"level"`
		Search      string   `json:"search"`
		NewestFirst *bool    `json:"newestFirst"`
		Filters     []Filter `json:"filters"`
	}
	if err := json.Unmarshal([]byte(trimmed), &raw); err != nil {
		return ReadQuery{}, ErrInvalidFilters
	}
	for _, f := range raw.Filters {
		if !isValidFilterField(f.Field) {
			return ReadQuery{}, ErrInvalidFilters
		}
	}
	q.Level = raw.Level
	q.Search = raw.Search
	if raw.NewestFirst != nil {
		q.NewestFirst = *raw.NewestFirst
	}
	q.Filters = raw.Filters
	return q, nil
}

func parseLogLine(line string) (LogEntry, bool) {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return LogEntry{}, false
	}

	if strings.HasPrefix(trimmed, "{") {
		var parsed map[string]any
		if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil && parsed != nil {
			msg, ok := parsed["message"].(string)
			if !ok {
				if b, mErr := json.Marshal(parsed); mErr == nil {
					msg = string(b)
				} else {
					msg = trimmed
				}
			}
			entry := LogEntry{
				Message: msg,
				Raw:     parsed,
			}
			if v, ok := parsed["timestamp"].(string); ok {
				entry.Timestamp = v
			}
			if v, ok := parsed["level"].(string); ok {
				entry.Level = v
			}
			if v, ok := parsed["context"].(string); ok {
				entry.Context = v
			}
			if v, ok := parsed["stack"].(string); ok {
				entry.Stack = v
			}
			if v, ok := parsed["ms"].(string); ok {
				entry.Ms = v
			}
			return entry, true
		}
	}

	return LogEntry{
		Level:   "unknown",
		Message: trimmed,
		Raw:     trimmed,
	}, true
}

func matchesQuery(e *LogEntry, q *ReadQuery) bool {
	if q.Level != "" && !strings.EqualFold(e.Level, q.Level) {
		return false
	}
	for _, f := range q.Filters {
		if f.Value == "" {
			continue
		}
		val := strings.ToLower(fieldValue(e, f.Field))
		needle := strings.ToLower(f.Value)
		matched := strings.Contains(val, needle)
		if f.Negated == matched {
			return false
		}
	}
	if q.Search != "" {
		needle := strings.ToLower(q.Search)
		haystack := strings.ToLower(strings.Join([]string{
			e.Timestamp, e.Level, e.Context, e.Message, e.Stack, rawString(e.Raw),
		}, " "))
		if !strings.Contains(haystack, needle) {
			return false
		}
	}
	return true
}

func fieldValue(e *LogEntry, field FilterField) string {
	switch field {
	case FieldTimestamp:
		return e.Timestamp
	case FieldLevel:
		return e.Level
	case FieldContext:
		return e.Context
	case FieldMessage:
		return e.Message
	case FieldStack:
		return e.Stack
	case FieldRaw:
		return rawString(e.Raw)
	default:
		return ""
	}
}

func rawString(raw any) string {
	if raw == nil {
		return ""
	}
	if s, ok := raw.(string); ok {
		return s
	}
	b, err := json.Marshal(raw)
	if err != nil {
		return ""
	}
	return string(b)
}

func isValidFilterField(f FilterField) bool {
	switch f {
	case FieldTimestamp, FieldLevel, FieldContext, FieldMessage, FieldStack, FieldRaw:
		return true
	default:
		return false
	}
}
