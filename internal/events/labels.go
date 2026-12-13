package events

var titles = map[string]string{"reminder": "交办事项提醒", "brief": "每日私人简报", "notification": "系统通知未能开启", "due": "一项承诺将在 24 小时内到期", "overdue": "一项承诺已过期，仍待履行", "daily": "有一条交流待整理", "change": "关联事项有了新进展"}
var rules = map[string]string{"reminder": "交办事项提醒", "brief": "每日私人简报", "notification": "开启系统通知", "due": "承诺到期前一天提醒", "overdue": "提醒我跟进逾期承诺", "daily": "每天汇总待整理的交流", "change": "关注关联事项的变化"}
var reasons = map[string]string{
	"unconfirmed":       "系统未及时确认，通知不会重复发送。",
	"daily_group":       "已加入今天的交流汇总，不会重复通知。",
	"digest":            "已合并到静默时段结束后的汇总通知。",
	"quiet":             "现在是静默时段，稍后再检查是否需要通知。",
	"disabled":          "你已关闭这条提醒规则。",
	"cooldown":          "过去六小时内已经提醒过这件事。",
	"rate_limit":        "过去十五分钟内已经尝试过系统通知，本次只保留在收件箱。",
	"duplicate":         "同一件事已有提醒，无需重复发送。",
	"stale":             "记录已更新或删除，原提醒不再适用。",
	"expired":           "已经错过这次提醒的有效时间。",
	"revoked":           "来源授权已失效。",
	"invalidated":       "提醒已读，或最新记录与设置已不再符合提醒条件。",
	"foreground":        "你正在使用工作台，无需额外弹窗。",
	"native_off":        "系统通知未开启，提醒已保存在收件箱。",
	"interrupted":       "上次退出时无法确认通知结果，不会重复发送。",
	"permission_denied": "系统未允许通知，提醒仍可在收件箱查看。",
	"send_failed":       "系统通知发送失败，提醒已保留。",
	"init_failed":       "系统通知暂时不可用，提醒已保留。",
	"unavailable":       "当前环境不支持系统通知。",
}

func explain(v Edge) string {
	if msg := reasons[v.ReasonCode]; msg != "" {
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
