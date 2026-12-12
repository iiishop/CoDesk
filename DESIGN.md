# CoDesk v2-b · Tier 1

Return only JSON like
{"version":"widget.v1","theme":"v2-b","root":{"type":"Card","children":[{"type":"Text","text":"本周工作","token":"--cd-text"},{"type":"List","queryId":"openWork"},{"type":"ActionButton","queryId":"openWork","actionId":"complete"}]}}

Stack, Grid and Card require nonempty children. Text, Badge and EmptyState require short plain text.
Progress and List require queryId. Choose openWork, openCommitments, dueCommitments, people or documents.
ActionButton is only for openWork with actionId complete and requires an openWork list.
Use at most 8 levels, 64 nodes and 20 rows per query. Never emit HTML, links, expressions, styles or code.
The host renders live data only after placement and labels actions itself.

Optional token names refer to frontend/src/styles/tokens.css. Keep airy surfaces, soft borders and restrained accents.

  --cd-surface: rgba(255, 255, 255, 0.86);
  --cd-surface-tint: #F4F7FF;
  --cd-border-soft: rgba(40, 51, 84, 0.08);
  --cd-text: #283354;
  --cd-text-secondary: #59678E;
  --cd-text-muted: #6E7DA6;
  --cd-accent: #3A63E6;
  --cd-accent-soft: rgba(58, 99, 230, 0.10);
  --cd-ok-text: #168251;
  --cd-warn-text: #B05B0A;
  --cd-error-text: #C43B5C;

Overlay and refresh tokens (host only)

  --cd-agent-stroke: #5B45C4;
  --cd-agent-fill: rgba(91, 69, 196, 0.08);
  --cd-agent-note-bg: #F6F3FF;
  --cd-agent-border: rgba(91, 69, 196, 0.34);
  --cd-agent-glow: 0 8px 24px rgba(91, 69, 196, 0.16);
  --cd-lasso-stroke: #3A63E6;
  --cd-lasso-fill: rgba(58, 99, 230, 0.09);
  --cd-widget-flash: rgba(58, 99, 230, 0.12);

Optional properties by primitive (numbers are JSON numbers)

    Stack direction=vertical|horizontal gap=xs|sm|md|lg align=start|center|end|stretch justify=start|between|end
    Grid columns=1|2|3 gap=sm|md
    Card surface=tint|solid padding=sm|md
    Text variant=title|subtitle|body|caption|metric tone=default|secondary|muted|accent|ok|warn|error clamp=1|2|3|none
    Progress tone=accent|ok|warn|error
    Badge tone=neutral|accent|ok|warn|error|collab|review
    ActionButton variant=primary|secondary|ghost|danger

Progress accepts a plain label. EmptyState accepts a plain description.
List and EmptyState allow at most one ActionButton child. Only openWork rows can be completed.
