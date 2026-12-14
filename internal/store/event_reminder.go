package store

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"time"
)

type Reminder struct{ Kind, Reason, Next string }

func ReminderMessage(condition string) Reminder { return messages[condition] }

var messages = map[string]Reminder{
	"near":     {"work_due", "事项临近截止", "核对交付进度"},
	"waiting":  {"work_wait", "预计回复日已过", "查看等待记录，确认是否需要跟进"},
	"blocked":  {"work_dependency", "前置事项尚未完成", "查看前置事项"},
	"report":   {"work_role", "尚未汇报", "核对汇报内容和接收人"},
	"decision": {"work_evidence", "有待决策的进展", "查看依据并确认下一步"},
}

func EventKey(fields ...string) string {
	// An array of strings has no unsupported JSON values or ambiguous separators.
	data, err := json.Marshal(fields)
	if err != nil {
		panic(err)
	}
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

// Blockers and reporters share a clock per condition. Individual waits do not.
func ReminderToken(work, condition, part, identity string) string {
	if condition == "blocked" || condition == "report" {
		return EventKey(work, condition, identity)
	}
	return EventKey(work, condition, part, identity)
}

func Quiet(now time.Time, start, end string) bool {
	v := now.Format("15:04")
	if start > end {
		return v >= start || v < end
	}
	return v >= start && v < end
}
