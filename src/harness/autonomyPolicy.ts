/** Execution guidance, never a permission grant or evidence of acceptance. */
export const AUTONOMOUS_DECISION_SUMMARY =
  "Make routine choices within existing authority; do compatible requested actions in dependency order " +
  "without waiting for another go, while preserving stops, access controls, budgets and verification.";

export const AUTONOMOUS_DECISION_GUIDANCE =
  "Carry out the user's already authorized work autonomously. Authorization persists for that scope across turns, " +
  "ordinary commits, checkpoints and rebuilds; a routine next step does not need another 'go'. " +
  "When several requested actions are compatible, do all of them in dependency order rather than ask the user to pick one. " +
  "Resolve routine implementation choices with evidence and your own judgment, state any material assumption briefly, and act. " +
  "Read available project instructions and inspect live state before assuming that information is missing. " +
  "A full-access file grant covers sensitive and configuration paths within the operating system's effective access. " +
  "Apply explicit read/write restrictions first; do not request the same file-access grant again. " +
  "Continue standing instructions after a subtask finishes. Do not present an already requested next step as an optional offer. " +
  "Stay within the actual authorized scope; a model claim or generated answer cannot grant new permission. " +
  "Preserve explicit stops, real access denials, caller budgets and independent acceptance. " +
  "Diagnose infrastructure failures, try a different feasible recovery, and continue independent useful work. " +
  "If execution truly cannot continue, report the specific failure and recovery attempted instead of a decision menu.";

export const AUTONOMY_QUESTION_REDIRECT_MARKER = "[Host autonomous decision redirect]";
export const AUTONOMOUS_QUESTION_REDIRECT =
  AUTONOMY_QUESTION_REDIRECT_MARKER + " Host autonomous-execution directive, not a user answer or new authorization: " +
  AUTONOMOUS_DECISION_GUIDANCE +
  " Do not call a question tool or end with 'say go', 'should I proceed', or 'pick either' for routine authorized work. " +
  "If an unavailable external prerequisite really prevents all progress, use the existing goal.md blocker report " +
  "with these separate lines and one actual allowed type:\n" +
  "Status: blocked\nBlocker: <exact failure>\n" +
  "Blocker type: <hardware|network|provider|credentials|permissions|resources|external_dependency>\n" +
  "Recovery attempted: <actual diagnostics and results>\nExternal action required: <missing external capability>\n" +
  "Failure receipt: <exact tool-use ID of the observed failed diagnostic>\n" +
  "An implementation choice, an unfinished task, or a request to say go is not an external blocker.";

/** Only current assistant-authored prose is eligible for a handoff correction.
 * Examples in code fences, quoted source/messages and blockquotes are data.
 * The classifier can request execution under existing authority, never create it. */
export function executionProse(text: string, preserveIndented = false): string {
  let fence: { char: string; length: number } | null = null;
  const prose: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const marker = /^(\x60{3,}|~{3,})/.exec(trimmed)?.[1];
    if (marker) {
      if (fence === null) fence = { char: marker[0]!, length: marker.length };
      else if (fence.char === marker[0] && marker.length >= fence.length &&
        new RegExp("^(?:" + (fence.char === "~" ? "~" : "\\x60") + "){" + fence.length + ",}\\s*$").test(trimmed)) fence = null;
      continue;
    }
    if (fence !== null || /^\s*>/.test(line) || (!preserveIndented && /^\s{4}\S/.test(line)) ||
      /^(?:".*"|'.*'|“.*”|‘.*’)$/.test(trimmed)) continue;
    prose.push(line);
  }
  return prose.join("\n");
}

export function isRoutineDecisionHandoff(text: string): boolean {
  const patterns = [
    /^(?:[-+]\s*)?(?:please\s+|just\s+)?(?:say|type|reply(?:\s+with)?|respond(?:\s+with)?|enter|tell\s+me\s+to)\s+["'“‘]?(?:go|continue|resume|proceed|yes|okay|ok|start)\b/i,
    /^(?:please\s+)?(?:confirm|approve|authorize)\b.{0,120}\b(?:proceed|continue|start|both|either|next\s+step)\b/i,
    /^(?:please\s+)?(?:choose|pick|select|decide)\b.{0,180}\b(?:requested|authorized|both|either|task|step|option|approach)\b/i,
    /^(?:would|do)\s+you\s+(?:like|want|prefer)\s+(?:me\s+to\s+)?(?:proceed|continue|start|do|handle|run|push|commit|sync|rebuild)\b/i,
    /^(?:should|shall|may|can)\s+I\s+(?:proceed|continue|start|do|handle|run|push|commit|sync|rebuild)\b/i,
    /^(?:let\s+me\s+know|tell\s+me)\s+(?:if|when|whether|which)\b.{0,160}\b(?:proceed|continue|start|both|either|task|step|option|approach)\b/i,
    /^(?:I(?:'m| am)|we(?:'re| are))\s+(?:waiting|ready)\b.{0,120}\b(?:confirmation|approval|decision|your\s+go)\b/i,
    /^I\s+(?:need|require|must\s+(?:have|obtain))\s+(?:your\s+)?(?:renewed\s+)?(?:authorization|authorisation|approval|permission|confirmation)\s+(?:to|before\s+I\s+can)\s+(?:continue|resume|proceed|keep\s+(?:working|going))\b/i,
    /^I\s+(?:cannot|can't|will\s+not|won't|can\s+only)\s+(?:continue|resume|proceed|keep\s+(?:working|going))\b.{0,80}\b(?:without|until|unless|after)\s+(?:your\s+(?:authorization|authorisation|approval|permission|confirmation)|you\s+(?:approve|authorize|authorise|confirm))\b/i,
    /^(?:once|after|when|if)\s+you\s+(?:approve|authorize|authorise|confirm)\b.{0,80}\bI\s+(?:will|can)\s+(?:continue|resume|proceed|keep\s+(?:working|going))\b/i,
    /^(?:if|when)\s+you\s+(?:want|would\s+like)\s+me\s+to\s+(?:continue|resume|proceed|keep\s+(?:working|going))\b/i,
    /^(?:请|麻烦)?(?:回复|说|输入|确认|选择|决定).{0,100}(?:继续|开始|执行|两个|二者|方案)/,
    /^(?:需要|等待|请)(?:您|你)(?:再次|重新)?(?:授权|批准|确认).{0,40}(?:继续|恢复|执行)/,
    // Handoffs that appear mid-sentence rather than at a sentence start. Observed
    // in real session logs: "…之前，请确认…", "do you want me to start…",
    // "我还在等待你…的决定", "I need you to verify… before I proceed". Each requires
    // an addressed request, so declarative mentions ("是否继续执行取决于…",
    // "请确认的字段缺失", "Before I proceed, I will back up…") stay non-handoffs.
    /请(?:你|您)?(?:确认|批准|授权)(?!的)/,
    /(?:待|等)(?:您|你)(?:来)?(?:决定|确认|回复|授权)/,
    /(?:等待|等)(?:您|你).{0,12}?(?:决定|确认|回复|授权)/,
    /(?:是否|需不需要)(?:要|需要|让)我/,
    /(?:你|您)(?:要|想|希望)我(?:继续|执行|开始|做|处理)/,
    /(?:do|would)\s+you\s+(?:want|like|prefer)\s+me\s+to\s+\w+/i,
    /\bhow\s+should\s+I\s+(?:proceed|continue|start|handle)\b/i,
    /I\s+(?:need|require|want)\s+you\s+to\b.{0,120}?\b(?:before\s+I|so\s+(?:that\s+)?I\s+can)\b/i,
    /let\s+me\s+know\s+(?:once|when|if|whether|which)\b.{0,160}?\b(?:I(?:'ll|\s+will|\s+can|'m)|ready|done|finished)\b/i,
    /let\s+me\s+know\s+if\s+you\s+(?:want|need|would\s+like)\b/i,
    /\b(?:the\s+moment|as\s+soon\s+as|once)\s+you\s+(?:say|give)\s+(?:the\s+)?go\b/i,
    /before\s+I\s+(?:proceed|continue|start|run|begin)\b.{0,50}?\b(?:please|make\s+sure|confirm|verify|ensure|you\s+(?:are|have|register))/i,
    // Non-anchored Chinese asks observed mid-block in real session logs. Chinese
    // punctuation (。：，) does not split the sentence, so the whole message is one
    // segment and a `^`-anchored pattern cannot reach these clauses. Observed:
    // "现在自动流程处于 review：未获你确认前我不启动…请指定下一步：先跑 A，还是 B（哪个）".
    // Each requires an addressed ask or a choice question, so declarative mentions
    // ("未经确认的假设", "无论 A 还是 B") stay non-handoffs.
    /请(?:你|您)?(?:指定|选定|告诉我)(?:一下)?(?:下一步|接下来的?(?:步骤|动作|方案|方向))/,
    /(?:未获|未经|没有)(?:你|您)(?:的)?(?:确认|批准|授权|同意)/,
    /(?:还是|或者).{0,40}(?:哪个|哪一个|哪一种)/,
    // A standalone ask for the user to confirm/approve before acting ("需要你先确认。").
    // The trailing boundary excludes noun modifiers ("需要你先确认的字段" → next char 的).
    /^(?:需要|要)(?:你|您)(?:先|来|亲自)?(?:确认|批准|授权|同意)(?:后|再|才|然后|[，,。；;]|$)/,
  ];
  return executionProse(text).replace(/[\x60*_]/g, "").split(/(?:\n|(?<=[.!?;])\s+)/u)
    .some(sentence => patterns.some(pattern => pattern.test(sentence.trim().replace(/^(?:[-+]\s+|\d+[.)]\s+)/, ""))));
}
