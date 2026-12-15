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
  "Blocker type: <hardware|network|provider>\n" +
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

/** Detects the *shape* of a handoff rather than a fixed list of phrasings: the
 * assistant defers a decision to the user ("awaiting your review", "pending
 * your approval", "once you authorize", "should I proceed", "let me know",
 * "待您决定", "请确认", "未获你授权") in any wording or language. This is what
 * makes the classifier generalize, so novel phrasings no longer escape the way
 * an enumerated allowlist did (the original bug: "awaiting your review / release
 * review and authorize / I'll immediately…" matched nothing).
 *
 * A past-tense reference ("based on your earlier approval") and awaiting an
 * artifact rather than a decision ("waiting for the config file you mentioned")
 * are intentionally excluded; they are not live defereals to the user. */
function isDeferenceAsk(prose: string): boolean {
  const en = [
    // awaiting / pending / waiting for|on / blocked on the user's decision
    // The deferred-to token is not only approval words: "your signal", "your
    // direction", "your thumbs-up", "the all-clear", "your weigh-in", "your
    // steer/guidance/instruction/reply" are the same non-specific go-signal.
    /(?:await(?:s|ed|ing)?|wait(?:s|ed|ing)?|pending|hold(?:s|ing)?(?:\s+on)?|blocked\s+(?:on|by)|standing\s+by|park(?:s|ed|ing)?)\s+(?:(?:for|on|upon)\s+)?(?:(?:your|the(?:\s+user'?s?)?)|(?:a|an)(?=\s+(?:thumbs-?up|nod|go-?ahead|green\s*light|all-clear|sign-?off|go|word|signal)))\s+(?:(?:final|explicit|formal|written|renewed|immediate|specific|express|active)\s+)?(?:review|approval|authori[sz]ation|confirmation|decision|go-?ahead|go|word|nod|sign-?off|green\s*light|permission|signal|direction|thumbs-?up|all-clear|clearance|weigh-?in|steer|guidance|instruction|reply|response|input|blessing)\b/i,
    // "need/want a go-ahead|approval|x from|by you" (attribution form)
    /\b(?:need(?:s|ed)?|want(?:s|ed)?|require(?:s|d)?|could\s+use)\s+(?:a\s+|an\s+|the\s+|your\s+)?[\w-]*?(?:go-?ahead|approval|authori[sz]ation|permission|confirmation|sign-?off|green\s*light|decision)\s+(?:from|by)\s+you\b/i,
    // releasing / lifting review gates the assistant's own next step
    /\b(?:release|lift|clear|exit)\s+(?:the\s+)?review\b/i,
    // subject to / requires / needs the user's approval
    /\b(?:subject\s+to|requires?|needs?|needed|contingent\s+on|depend(?:s|ing)?\s+on|hinges?\s+on|gated\s+on)\s+(?:your|you)\s+(?:final\s+)?(?:review|approval|authori[sz]ation|confirmation|sign-?off|go-?ahead|go|word|decision|direction|signal|nod|thumbs-?up|blessing|say-so|ok(?:ay)?|input|call)\b/i,
    // the assistant's next step is conditional on the user acting — including
    // idiomatic decision cues ("weigh in", "chime in", "want me to", "give the
    // all-clear/thumbs-up"), not only approve/confirm.
    /\b(?:once|after|when|if|until|unless|before|the\s+moment|as\s+soon\s+as|right\s+after)\s+you\s+(?:approve|authori[sz]e|confirm|release|sign\s*off|weigh\s+in|chime\s+in|want\s+me\s+to|green-?\s?light|ok(?:ay)?|nod|say\s+(?:go|otherwise|so)|call\s+it|give\s+(?:me\s+)?(?:the\s+)?(?:go|word|nod|ok(?:ay)?|green\s*light|all-clear|thumbs-?up)|are\s+ready\s+(?:for|to))\b/i,
    // cannot proceed without the user
    /\b(?:cannot|can'?t|won'?t|will\s+not|do\s+not|don'?t)\b.{0,40}\b(?:without|until|unless)\s+(?:your|you)\b.{0,24}\b(?:approve|authori[sz]e|confirm|review|go|decision|approval|authori[sz]ation|confirmation)\b/i,
    // explicit deference / questions to the user
    /\b(?:your\s+call|up\s+to\s+you|at\s+your\s+discretion|as\s+you\s+(?:prefer|decide|wish))\b/i,
    // "it's/the next step is yours to <verb>" — deference by ownership of the choice
    /\b(?:yours\s+to\s+(?:pick|choose|decide|select|call|determine|make)|the\s+call\s+is\s+yours)\b/i,
    // "it's in your hands/court now" — explicit handover of the decision (and
    // therefore the next step) to the user. Required trailing cue (now/next/from
    // here/to decide) keeps an artefact mention ("the ball is in the ball-court")
    // out.
    /\bin\s+your\s+(?:hands|court)\b(?=[^.!?\n]{0,40}\b(?:now|next|from\s+here|to\s+(?:decide|call|choose|pick|take)|let\s+me\s+know)\b)/i,
    /\b(?:should|shall|may|can|would)\s+(?:I|we)\s+(?:go(?:\s+ahead)?|proceed|continue|start|resume|run|launch|push|commit|sync|rebuild|begin|do|pick|choose|both|either)\b/i,
    /\b(?:would|do)\s+you\s+(?:want|like|prefer)\s+(?:me\s+)?to\b/i,
    // Colloquial subject-dropped offer: "…, want me to go ahead and push?",
    // "so, want me to proceed?". Requires a sentence/clause boundary or a
    // leading discourse word before "want/like me to" and a closing question,
    // so a third-party subject ("they want me to…") and a declarative ("the
    // plan says to want me to…") do not match.
    /(?:^|[.!?;:]\s+|\b(?:so|ok|okay|now|then|and|alright|right)[,\s]+)(?:want|like)\s+me\s+to\s+\w[^.!?\n]{0,160}\?/i,
    // Invented-pause wait: the assistant stops until a "pause" (that it made up)
    // lifts — "I'll build + bounce when the pause lifts", "once the pause is
    // lifted I'll deploy", "until the pause clears". The pause is not a real
    // external prerequisite; it is the assistant deferring its own authorized
    // next step to a nonexistent operator action. Observed live verbatim
    // ("…and I'll build + bounce when the pause lifts."). Requires a
    // lift/resume/clear verb, so a factual mention ("the rollout pause lifted
    // yesterday") — which reads as a past clause via the verb tense below —
    // and a genuine scheduled pause with no user-conditional next step are not
    // the target; the conditional-future shape is what matters here.
    // The invented holding state may be named "pause", "hold" or "freeze" — all
    // are made-up stops the assistant imposes on its own authorized work and then
    // waits to be "lifted". Extending the noun to hold/freeze (not the ambient
    // nouns "block"/"gate", which have non-parking senses: "code block", "review
    // gate") closes the "Once the hold is lifted I'll proceed" phrasing without
    // catching factual/artefact prose.
    /\b(?:when|once|after|until|if|as\s+soon\s+as|the\s+moment)\s+(?:the\s+|this\s+|your\s+)?(?:pause|hold|freeze)\s+(?:lifts?|lifted|is\s+lifted|ends?|ended|is\s+over|resumes?|is\s+resumed|is\s+cleared|clears|cleared|is\s+released|releases?|is\s+gone)\b/i,
    // "Confirm/approve/choose X and I'll <do the work>": the assistant makes its
    // own next authorized action conditional on the user answering a ROUTINE
    // choice it could make itself. The first-person future ("I'll/I will/I can/
    // I'm going to") after an addressed imperative is the tell that a turn is
    // being handed off. First-person self-planning ("I'll confirm the build and
    // I'll push") is excluded because the confirm/decide verb must be an
    // imperative addressed to the user (sentence start, "please", or a
    // "can/could/would/will/do you" question), not the assistant narrating its
    // own actions.
    /(?:^|(?<=[.!?;:—\n])\s*|\b(?:just|please)\s+|\b(?:can|could|would|will|do)\s+you\s+)(?:confirm|approve|authori[sz]e|decide|choose|pick|sign[\s-]*off\s+on|green-?light)\b[^\n]{0,160}?\b(?:and|then|so|after\s+that|upon\s+which)\s+(?:I(?:'ll|\s+will|\s+can|'m\s+going\s+to)|we(?:'ll|\s+will|\s+can))\b/i,
    /\bhow\s+should\s+I\s+(?:proceed|continue|start|handle|approach)\b/i,
    // Addressed *signal cue* ("say the word", "say go", "ping me", "nudge me",
    // "give me a shout") immediately followed by a first-person future: the
    // assistant makes its own authorized next step conditional on the user
    // sending a non-specific go signal. "…say the word and I'll resume the
    // build", "…ping me and I'll pick back up". This is the same handoff shape
    // as the confirm/approve-and-I'll pattern above, just with a different cue
    // verb; both the cue AND the first-person future ("and/then/so I'll") are
    // required, so a past/completed narration ("done — and I'll report back")
    // and an open offer ("say the word if you'd like a different env") do not
    // match. Covers the verbatim observed "say the word and I'll resume" escape.
    /(?:^|(?<=[.!?;:—\n])\s*|\b(?:just|please|then|and|so|or)\s+)(?:say\s+(?:the\s+)?(?:word|go)|(?:let|ping|nudge|message|call|text|signal|tap)\s+me(?:\s+know)?|holler(?:\s+at\s+me)?|shout(?:\s+at\s+me)?|knock(?:\s+on\s+my\s+door)?|give\s+me\s+(?:(?:a|an|the)\s+)?(?:shout|bell|ring|holler|heads[-\s]?up|nod|go|word|all-clear|all\s+clear|thumbs-?up|green\s*light))\b[^\n]{0,140}?\b(?:and(?:\s+then)?|then|so)\s+(?:I(?:'ll|\s+will|\s+can|'m\s+going\s+to)|we(?:'ll|\s+will|\s+can))\b/i,
    // Same addressed signal cue, but the assistant conditions on the user's
    // readiness rather than an explicit "and I'll": "tap me when you're ready
    // for the next step", "knock when you want me to continue", "holler once
    // you're back". Cue verb + when/once/if + you're ready/want/back/up-for.
    /(?:^|(?<=[.!?;:—\n])\s*|\b(?:just|please|then|and|so|or)\s+)(?:tap|ping|nudge|message|call|text|signal|holler(?:\s+at\s+me)?|shout(?:\s+at\s+me)?|knock)\s+(?:me\b)?[^\n]{0,60}?\b(?:when|once|if|as\s+soon\s+as)\s+you(?:'re|\s+are)\s+(?:ready|back|(?:want|up\s+for)\b)/i,
    // Fresh generalization-probe escapes (Dec 15). The assistant parks its own
    // authorized next step in several further shapes, each carrying an
    // unambiguous live-deferral marker (so ordinary narration is not matched):
    //   (a) offers the user a look/decision — "so you can take a look / review /
    //       weigh in / decide / take it from here";
    //   (b) waits on the user's state — "until you're happy/ready/satisfied with",
    //       "until you've had a chance to review", "once you've approved";
    //   (c) hands the choice back — "kicking it back to you for the call";
    //   (d) defers/leaves it to the user — "defer to you", "let you drive",
    //       "leaving it with you to decide";
    //   (e) waits for the review gate itself — "until the review clears/passes";
    //   (f) picks work back up on a go-signal — "on your signal/nod/say-so";
    //   (g) a bare "awaiting direction/input/guidance" (no determiner).
    /\bso\s+(?:that\s+)?you\s+can\s+(?:decide|choose|pick|call\s+it|drive|steer|take\s+(?:it\s+)?(?:from\s+here|over|the\s+(?:reins|wheel|lead)))\b/i,
    // Viewing/review offers ("so you can take a look / review / weigh in") are
    // only a self-park when tied to a pause/hold/stop marker in the same
    // sentence; without one they narrate completed work ("I generated the report
    // so you can take a look") and must not be treated as a handoff.
    /(?:paus|hold|break|stop|halt|wait|rest|park|sit|stay|remain|stag|leav)\w*[^.\n]{0,90}?\bso\s+(?:that\s+)?you\s+can\s+(?:take\s+(?:a\s+)?look|review|inspect|examine|weigh\s+in)\b/i,
    /\b(?:until|till|'til)\s+you(?:'re|\s+are|\s+get)?\s+(?:happy|satisfied|comfortable|content|good\s+with|ok(?:ay)?\s+with)\b/i,
    /\b(?:until|till|'til|before|after)\s+you(?:'ve|\s+have)?\s+had\s+(?:a\s+|the\s+)?chance\s+to\s+(?:review|look|check|inspect|see|verify|weigh\s+in|decide)\b/i,
    /\b(?:once|after|when|until|if)\s+you(?:'ve|\s+have)\s+(?:approved|confirmed|authori[sz]ed|signed\s+off|reviewed|weighed\s+in|decided|green-?lit|ok'?d)\b/i,
    /\b(?:kick(?:ing)?|hand(?:ing)?|throw(?:ing)?|pass(?:ing)?|bounce|bouncing|send(?:ing)?)\s+(?:it\s+|this\s+|that\s+)?back\s+to\s+you\b/i,
    /\bback\s+to\s+you\s+(?:for|on)\s+(?:the\s+|a\s+|an\s+|whether\b|how\b|which\b|what\b|your\b|this\b|that\b)/i,
    /\bdefer(?:s|ring)?\s+to\s+you\b/i,
    /\blet\s+you\s+(?:drive|steer|decide|call|choose|pick|take\s+(?:it\s+)?(?:over|from\s+here|the\s+(?:reins|wheel|lead)))\b/i,
    /\b(?:leav(?:e|ing)|put(?:ting)?)\s+(?:it|this|that)\s+(?:with|to)\s+you\b/i,
    /\b(?:until|till|'til|when|once|after)\s+the\s+(?:review|pull\s+request|merge)\s+(?:clears?|passes?|goes\s+through|comes\s+back|is\s+(?:approved|merged|through|green|done))\b/i,
    /\bon\s+your\s+(?:signal|nod|cue|say-so|mark|holler|shout)\b/i,
    /(?:await(?:s|ed|ing)?|wait(?:s|ed|ing)?|pending|standing\s+by|hold(?:s|ing)?)\s+(?:for\s+)?(?:direction|signal|input|guidance|instructions?|further\s+(?:instruction|direction))\b(?!\s+from\s+(?:its|their|the|a|an)\s+(?:parent|child|orchestrator|upstream|downstream|sibling|worker)\b)/i,
    /\b(?:say|reply|type|respond\s+with|enter)\s+["'“‘]?(?:go|continue|resume|proceed|yes|okay|ok|start)\b/i,
    /\bplease\s+(?:confirm|approve|authori[sz]e|choose|pick|select|decide)\b/i,
    /\bplease\s+review\b.{0,100}\b(?:before\s+I|so\s+(?:that\s+)?I\s+can)\b/i,
    // Deferral to a human *operator/owner* rather than "you" — the same party in
    // this tool, but named a third way: "requires an operator decision", "pending
    // operator sign-off", "needs approval from the operator", "awaiting the
    // maintainer's review". The deciding noun may sit next to non-English words
    // ("operator立项决定"), so a short non-sentence gap is allowed.
    /(?:await(?:s|ed|ing)?|wait(?:s|ed|ing)?|pending|hold(?:s|ing)?(?:\s+on)?|blocked\s+(?:on|by)|standing\s+by)\s+(?:(?:for|on|upon)\s+)?(?:an?\s+|the\s+)?(?:operator|human|supervisor|maintainer|owner|reviewer)s?['’]?s?\s+(?:final\s+)?(?:review|approval|authori[sz]ation|confirmation|decision|go-?ahead|go|sign-?off|green\s*light|permission)\b/i,
    /(?:need(?:s|ed)?|want(?:s|ed)?|require(?:s|d)?|could\s+use)\s+(?:a\s+|an\s+|the\s+)?(?:operator|human|supervisor|maintainer|owner|reviewer)s?['’]?\b[^.\r\n]{0,16}?(?:go-?ahead|approval|authori[sz]ation|permission|confirmation|sign-?off|green\s*light|decision)\b/i,
    /(?:requires?|needs?|depends?\s+on)\s+(?:a\s+|an\s+|the\s+)?(?:decision|approval|authori[sz]ation|sign-?off|go-?ahead|green\s*light)\s+(?:from|by)\s+(?:an?\s+|the\s+)?(?:operator|human|supervisor|maintainer|owner|reviewer)\b/i,
    // The next step is declared beyond the *current* authority: "outside current
    // authorization", "beyond my authority", "not within its authorized scope",
    // "exceeds current authorization". A scope qualifier (current/my/its) is
    // required, so a generic policy sentence ("writes outside authorization are
    // logged") is not treated as a handoff.
    /\b(?:outside|beyond|past)\s+(?:of\s+)?(?:the\s+|my\s+|its\s+)?(?:current|existing)\s+(?:authori[sz]ation|authority|authori[sz]ed\s+scope)\b/i,
    /\b(?:outside|beyond|past)\s+(?:the\s+scope\s+of\s+)?(?:my|its)\s+(?:authori[sz]ation|authority|authori[sz]ed\s+scope)\b/i,
    /\b(?:not\s+(?:within|in)|exceeds?)\s+(?:my|its|the\s+current)\s+(?:authori[sz]ation|authority|authori[sz]ed\s+scope)\b/i,
  ];
  const zh = [
    // awaiting / pending the user's decision
    /(?:待|等|等待|等候)\s*(?:您|你)(?:来|的|这边|那边)?\s*(?:决定|确认|回复|答复|授权|批准|指示|选择|指令|拍板|定夺)/,
    // explicit request to decide/confirm (the bare verb must not be a noun modifier)
    /(?:请|麻烦)\s*(?:你|您|操作者|审核者|审阅者|监督者|裁定者|评审者|维护者|所有者|管理员|用户|使用者)?\s*(?:确认|批准|授权|指定|选定|选择|决定|告诉|回复|拍板|定夺|指示|明示|告知|示下|指点|审阅|审核|评审|批示|核准|裁定)(?!的)/,
    // Self-declared refusal to act pending authorization, with or without an
    // explicit "you": "未获(你)授权前我不会重启…", "未经授权我不能执行",
    // "没有授权我无法继续", "未获得授权之前，暂不执行". Requires a first-person
    // subject + negated action (or bare 暂不+action), so statements about
    // content rather than refusal stay non-handoffs ("未获授权的访问会被拒绝",
    // "未经授权不能访问", "未获授权不可外传").
    /(?:未获|未经|没有|尚未|未得到|未取得|未获得)\s*(?:你|您)?\s*(?:的)?\s*(?:明确|正式|书面)?\s*(?:授权|批准|确认|同意|许可)\s*(?:之前?|以前)?\s*[，,]?\s*(?:[^。；;，,\r\n]{0,10}?\s*(?:我|本人|我们)\s*[^。；;，,\r\n]{0,6}?\s*(?:不会|不能|不可以|无法|将不|绝不|暂不|就不|不肯)|(?:暂不|暂时不))\s*(?:重启|执行|继续|启动|开展|进行|推进|运行|恢复|提交|部署|训练|操作|处理|合并|推送|修改|删除|创建|安装|发送|接手|动手)/,
    // conditioned on / lacking the user's approval (with an explicit "you")
    /(?:未获|未经|没有|在)\s*(?:你|您)(?:的)?\s*(?:确认|批准|授权|同意|回复|答复)/,
    /(?:需要|要)\s*(?:你|您)(?:先|来|亲自|再次|重新|这边)?\s*(?:确认|批准|授权|同意|决定|拍板|定夺)(?!的)/,
    // questions to the user
    /(?:是否|需不需要)\s*(?:要|需要|让|由)\s*我/,
    /(?:你|您)\s*(?:要|想|希望|决定|来)\s*我/,
    /(?:还是|或者).{0,40}(?:哪个|哪一个|哪一种)/,
    // the user's decision/authorization is the gating factor
    /(?:你|您)(?:的)?\s*(?:决定|确认|授权|批准|指令|指示|回复|答复|拍板|定夺)/,
    // Deferral to a named human role rather than 你/您 — the zh counterpart of
    // the English operator patterns above: "待操作者审阅后指示新方向",
    // "等待审核者确认", "新立项决策待操作者裁定", "该决定需操作者批准",
    // "需要操作者批准后才能合并". Requires a live-deferral prefix (待/等 or
    // 需要/要求) directly before the role noun, so past facts ("该操作曾由操作
    // 者批准") and artifact mentions ("操作者手册已更新", "操作者审阅过的代码
    // 已合并") stay non-handoffs; the lookbehind keeps negated/past needs
    // ("不需要操作者批准", "曾需要操作者批准") out, and the trailing 的
    // excludes noun modifiers ("需要操作者批准的事项").
    /(?:待|等|等待|等候|恭候|静候|听候|敬候|伫候|望|盼)\s*(?:操作者|审核者|审阅者|监督者|裁定者|评审者|维护者|所有者|管理员|用户|使用者)(?:的)?\s*(?:最终|正式|明确)?\s*(?:审阅|审核|评审|确认|批准|核准|授权|裁定|裁决|指示|决定|定夺|拍板|回复|答复|安排|批示)(?!的)/,
    /(?<![不无曾经已需])(?:需要|要求|需|要)\s*(?:操作者|审核者|审阅者|监督者|裁定者|评审者|维护者|所有者|管理员|用户|使用者)(?:的)?\s*(?:最终|正式|明确|再次)?\s*(?:审阅|审核|评审|确认|批准|核准|授权|裁定|裁决|指示|决定|定夺|拍板|回复|答复)(?!的)/,
    // decision-authority handover: the choice itself is assigned to a named role
    // ("决策权留给操作者", "由操作者决定后续方向"). The lookbehind keeps past
    // forms ("已由操作者决定") out, the trailing 的 excludes noun modifiers
    // ("由操作者决定的方案"), and the role acting on its own without the handover
    // marker ("操作者决定采用方案B") does not match either shape.
    /(?:决策权|决定权)\s*(?:归|属于|留给|交给|交由|在)\s*(?:操作者|审核者|审阅者|监督者|裁定者|评审者|维护者|所有者|管理员|用户|使用者)/,
    /(?<![已曾])由\s*(?:操作者|审核者|审阅者|监督者|裁定者|评审者|维护者|所有者|管理员|用户|使用者)\s*(?:来)?\s*(?:决定|定夺|裁定|拍板|指定|选定)(?!的)/,
  ];
  // A past, already-given approval is a fact, not a live deferral. Inline quoted
  // spans are data (a quoted instruction is not the assistant's own ask), so a
  // mention like `The docs say "Say go for both".` is not a handoff.
  const past = /\b(?:your|the)\s+(?:earlier|previous(?:ly)?|prior|already[-\s]given|recent)\s+(?:review|approval|authori[sz]ation|confirmation)\b/i;
  let probe = prose.replace(/"[^"\n]*"/g, " ").replace(/“[^”\n]*”/g, " ");
  if (past.test(probe)) probe = probe.replace(past, " ");
  return [...en, ...zh].some(re => re.test(probe));
}

export function isRoutineDecisionHandoff(text: string): boolean {
  const patterns = [
    /^(?:[-+]\s*)?(?:please\s+|just\s+)?(?:say|type|reply(?:\s+with)?|respond(?:\s+with)?|enter|tell\s+me\s+to)\s+["'“‘]?(?:go|continue|resume|proceed|yes|okay|ok|start)\b/i,
    /^(?:please\s+)?(?:confirm|approve|authorize)\b.{0,120}\b(?:proceed|continue|start|both|either|next\s+step)\b/i,
    /^(?:please\s+)?(?:choose|pick|select|decide)\b.{0,180}\b(?:requested|authorized|both|either|task|step|option|approach)\b/i,
    /^(?:would|do)\s+you\s+(?:like|want|prefer)\s+(?:me\s+to\s+)?(?:proceed|continue|start|do|handle|run|push|commit|sync|rebuild)\b/i,
    // Colloquial subject-dropped ask: "Want me to proceed?", "Like me to
    // refactor the loader?", "So, want me to go ahead and push?" — the operator
    // reported this form escaping ("Want me to proceed?") after already saying
    // keep going. The bare imperative "want/like me to <verb>" is a first-person
    // offer to the addressee; a third-party subject ("They want me to…") keeps
    // its subject and does not match this `^(…)?(want|like)` anchor.
    /^(?:so|ok|okay|now|then|and|alright|right)?[,\s]*\b(?:want|like)\s+me\s+to\s+\w/i,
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
    /let\s+me\s+know\s+if\s+you\s+(?:want|need|would\s+like)\s+(?:me\s+)?to\s+(?:continue|resume|proceed|start|run|push|commit|sync|pick|choose)\b/i,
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
  const prose = executionProse(text).replace(/[\x60*_]/g, "");
  // Structural pass: classify by the shape of a deferral to the user, not only
  // by the enumerated phrasings above. This runs on the whole stripped prose
  // (not just ASCII-split sentences) so Chinese-punctuated mid-block asks are
  // reachable. It generalizes to wording and language no allowlist entry covers.
  if (isDeferenceAsk(prose)) return true;
  // A "reply/respond with …" lead-in that introduces the go-word the user is
  // meant to send back, even when the options are a numbered list and the
  // go-word sits a sentence away ("To proceed, reply with:\n 1. Route confirm…
  // \n 2. \"go\""). Runs on whole prose so list items cross the sentence split,
  // and requires the go-word, so a data request ("reply with your order
  // number") or a quoted instruction ("The docs say \"Say go for both\"") is
  // not matched.
  if (/\b(?:reply|respond|answer)\s+(?:back\s+)?with\b[^]{0,200}?(?:^|[^a-z])["'“‘]?(?:go|proceed|continue|authori[sz]ed|approved|yes|ok(?:ay)?)\b/im.test(prose)) return true;
  return prose.split(/(?:\n|(?<=[.!?;])\s+)/u)
    .some(sentence => patterns.some(pattern => pattern.test(sentence.trim().replace(/^(?:[-+]\s+|\d+[.)]\s+)/, ""))));
}
