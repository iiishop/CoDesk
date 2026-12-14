package events

import "github.com/iiishop/CoDesk/internal/events/journal"

var rules = map[string]string{"reminder": "交办事项提醒", "brief": "每日私人简报", "notification": "开启系统通知", "due": "承诺到期前一天提醒", "overdue": "提醒我跟进逾期承诺", "daily": "每天汇总待整理的交流", "change": "关注关联事项的变化"}

func explain(v Edge) string {
	if msg := journal.Reason(v.ReasonCode); msg != "" {
		return msg
	}
	switch v.TargetType {
	case "rule":
		return "这件事符合你的提醒设置。"
	case "inbox":
		return "已放入收件箱。"
	case "summary":
		return "已与其他提醒合并，可以展开查看。"
	}
	switch v.Outcome {
	case "pending":
		return "等待检查系统通知设置。"
	case "attempted":
		return "正在提交通知。"
	case "submitted":
		return "已提交给系统，是否显示取决于系统设置。"
	}
	return "请在收件箱查看提醒。"
}
