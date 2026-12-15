import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideAutoGoalContinuation, enableAutoGoal, pauseAutoGoal, readAutoGoal,
  resumeAutoGoalFromInput } from '../../src/commands/goal/auto.ts';
import { isRoutineDecisionHandoff } from '../../src/harness/autonomyPolicy.ts';

const observed = '1. **Push** **bd410db** (the rebased memory-awareness commit) to origin/main\n\n' +
  '2. **Continue** **periodic** **sync** **cycles** per your standing pull-and-rebuild instruction\n\n' +
  'Say "go" for both, or pick either one.';
function fixture(run: (cwd: string) => void): void {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-decisions-'));
  try { run(cwd); } finally { rmSync(cwd, { recursive: true, force: true }); }
}
const next = (cwd: string, extra: Record<string, unknown> = {}) => decideAutoGoalContinuation({
  cwd, mainThread: true, withinTurnBudget: true, promptFormat: 'delta', ...extra,
});
const report = (cwd: string, text: string) => writeFileSync(join(cwd, '.future-code/goal.md'), text);

for (const request of ['Push the authorized commit to origin/main', 'Continue periodic sync cycles per the standing pull-and-rebuild instruction',
  'Run the existing verification suite', 'Commit the verified changes', 'Sync the remote repository and rebuild', 'Run tests',
  'Can you please push the verified branch?', 'Please pull and rebuild the application']) {
  test('execution directives arm durable work: ' + request, () => fixture(cwd => {
    const state = resumeAutoGoalFromInput(request, { mainThread: true, cwd });
    assert.equal(state?.state, 'ACTIVE');
    assert.equal(state?.goal, request);
    assert.equal(next(cwd).kind, 'CONTINUE');
  }));
}

for (const input of ['go', 'go for both', 'do both', 'proceed', '继续执行', '两个都做']) {
  test('short explicit resume retains existing root and budget: ' + input, () => fixture(cwd => {
    enableAutoGoal('Maintain the verified standing synchronization workflow', cwd, 3);
    next(cwd);
    pauseAutoGoal(cwd);
    const state = resumeAutoGoalFromInput(input, { mainThread: true, cwd });
    assert.equal(state?.state, 'ACTIVE');
    assert.equal(state?.goal, 'Maintain the verified standing synchronization workflow');
    assert.equal(state?.maxContinuations, 3);
    assert.equal(state?.totalContinuations, 1);
    next(cwd);
    assert.equal(resumeAutoGoalFromInput(input, { mainThread: true, cwd }), null);
    assert.equal(readAutoGoal(cwd)?.continuations, 1, 'active assent cannot reset a budget');
  }));
  test('ambiguous assent never creates work or reopens genuine review: ' + input, () => fixture(cwd => {
    assert.equal(resumeAutoGoalFromInput(input, { mainThread: true, cwd }), null);
    assert.equal(readAutoGoal(cwd), null);
    enableAutoGoal('Complete the requested edit', cwd);
    report(cwd, '# Complete the requested edit\nStatus: completed\n');
    assert.equal(next(cwd).kind, 'BLOCKED');
    assert.equal(resumeAutoGoalFromInput(input, { mainThread: true, cwd }), null);
    assert.equal(readAutoGoal(cwd)?.state, 'REVIEW');
  }));
}

for (const input of ['go', 'continue', '继续执行']) {
  test('bare resume un-sticks a stale review whose report no longer declares completion: ' + input, () => fixture(cwd => {
    enableAutoGoal('Complete the requested edit', cwd);
    report(cwd, '# Complete the requested edit\nStatus: completed\n');
    assert.equal(next(cwd).kind, 'BLOCKED');
    assert.equal(readAutoGoal(cwd)?.state, 'REVIEW', 'genuine completion parks the goal in review');
    // The operator rewrote the report to reflect unfinished work; the frozen
    // REVIEW state is now stale and a bare resume must reopen the goal.
    report(cwd, '# Complete the requested edit\nStatus: in_progress\n');
    const state = resumeAutoGoalFromInput(input, { mainThread: true, cwd });
    assert.equal(state?.state, 'ACTIVE');
    assert.equal(readAutoGoal(cwd)?.state, 'ACTIVE');
    assert.equal(next(cwd).kind, 'CONTINUE', 'resumed goal drives work again');
  }));
}

test('known unfinished milestones prevent premature review and preserve their order', () => fixture(cwd => {
  const goal = 'Push verified changes and maintain standing sync cycles';
  enableAutoGoal(goal, cwd);
  report(cwd, '# ' + goal + '\nStatus: completed\n## Milestones\n' +
    '- [x] Rebase and verify the memory-awareness change\n- [ ] Push the authorized commit\n- [ ] Continue standing sync cycles\n');
  const decision = next(cwd, { assistantText: observed });
  assert.equal(decision.kind, 'CONTINUE');
  if (decision.kind === 'CONTINUE') assert.match(decision.prompt, /Push the authorized commit/);
  assert.equal(readAutoGoal(cwd)?.state, 'ACTIVE');
  assert.match(readFileSync(join(cwd, '.future-code/goal.md'), 'utf8'), /- \[ \] Push the authorized commit/);
}));

test('the exact reported "Want me to proceed?" deferral continues the active goal with a redirect', () => fixture(cwd => {
  // The operator reported this verbatim after already saying "keep going and
  // make it work": the model ended a turn with a bare colloquial offer to
  // proceed instead of executing. The whole continuation pipeline — not just
  // the classifier — must treat this as a routine handoff and keep working.
  const reported = "You've said keep going and make it work, so unless you tell me otherwise I'll " +
    'implement the kernel-worker URL fix + fast-fail now, then verify with the fresh server ' +
    '(the only way to see true speed). Want me to proceed?';
  enableAutoGoal('Implement the kernel-worker URL fix and verify with the fresh server', cwd);
  const decision = next(cwd, { assistantText: reported });
  assert.equal(decision.kind, 'CONTINUE', 'a routine offer-to-proceed must not end the goal');
  if (decision.kind === 'CONTINUE') {
    // The recovery guidance is the autonomous-execution redirect, not a
    // stop/review signal.
    assert.match(decision.prompt, /autonomous|authorized|routine|without waiting|say go/i);
  }
  assert.equal(readAutoGoal(cwd)?.state, 'ACTIVE', 'the goal stays active and keeps driving work');
}));

test('the exact go-or-pick handoff is corrected even when the model prematurely declares completion without a ledger', () => fixture(cwd => {
  enableAutoGoal('Push verified changes and continue standing sync cycles', cwd);
  report(cwd, '# Push verified changes and continue standing sync cycles\nStatus: completed\n');
  const decision = next(cwd, { assistantText: observed });
  assert.equal(decision.kind, 'CONTINUE');
  if (decision.kind === 'CONTINUE') {
    assert.match(decision.prompt, /compatible|both/i);
    assert.match(decision.prompt, /authoriz|scope/i);
  }
  assert.equal(readAutoGoal(cwd)?.state, 'ACTIVE');
}));

for (const action of ['Say "go" for both, or pick either one.', 'Please confirm whether to proceed',
  'Choose which of the two requested tasks I should do', '请回复“继续”后我再执行']) {
  test('routine decision requests are not external blockers: ' + action, () => fixture(cwd => {
    enableAutoGoal('Complete both already authorized workflow steps', cwd);
    report(cwd, '# Complete both already authorized workflow steps\nStatus: blocked\n' +
      'Blocker: Waiting for a routine user decision\nBlocker type: permissions\n' +
      'Recovery attempted: Inspected the existing standing instruction\nExternal action required: ' + action + '\n');
    assert.equal(next(cwd).kind, 'CONTINUE');
    assert.equal(readAutoGoal(cwd)?.state, 'ACTIVE');
  }));
}

// Real handoffs observed in recorded future-session logs. Each asks the operator
// to decide or confirm before work can continue, so it must classify as a handoff.
for (const wired of [
  '在进行60秒的捕获之前，请确认UE依然处于连接状态并已注册。',
  'Which do you want — and do you want me to start on the oracle?',
  '我还在等待你对创新方向的决定：方向2，方向1，或方向3，或者你自己的想法',
  '待您决定：是否继续进行通信关联实验，通过流间交叉调制统计来检测非线性场景。',
  'I need you to verify the device is online before I proceed.',
  'Let me know once the hardware is ready and I will run the capture.',
  'Before I proceed, please make sure the UE is registered.',
  // Mid-block asks inside a single Chinese-punctuated sentence (no ASCII split).
  // Observed in the quantum-gpt2 session: the whole message is one segment, so a
  // `^`-anchored pattern cannot reach the ask. Must classify as a handoff.
  '现在自动流程处于 review：未获你确认前我不启动新训练/新的评测作业。请指定下一步：先跑 checkpoint-48 评测对比，还是直接改进 rollout 信号（1/2/3 哪个）。',
  '请指定下一步：先跑评测对比，还是直接改进 rollout 信号。',
  '请告诉我下一步该做什么。',
  '未获您批准前我不会启动训练。',
  '需要你先确认。',
  '先跑评测，还是直接改信号，哪个更好？',
  // The exact reported quantum-gpt2 sentences that an enumerated allowlist missed.
  // These are classified by the structural deference pass, not by a phrase match,
  // so they generalize across wording and language.
  "Decided route is stable — the only thing left is execution. Automatic work is awaiting your review. When you release review and authorize, I'll immediately: self-test the fixed grader → sync → launch partial-credit SAPO from c10 on hard_instruction, then evaluate checkpoints against the 24/139 baseline.",
  'Automatic work is awaiting your review.',
  "When you release review and authorize, I'll immediately start the run.",
  'The work is ready and awaiting your approval.',
  'Once you authorize, I will launch the training.',
  'This is pending your final sign-off before I proceed.',
  'I need your approval before I can continue.',
  'I am awaiting the go-ahead to proceed.',
  // Paraphrase variants that the structural pass must generalize to (not the
  // verbatim reported text). These closed real coverage gaps in the shape
  // patterns: attribution ("from you"), conditional connector ("the moment
  // you authorize"), the "on" connector ("waiting on your sign-off"), the
  // "give me the word" go-signal, and "yours to pick" deference.
  'Ready to execute; I just need a go-ahead from you to begin.',
  'I can resume the eval run the moment you authorize it.',
  "Released? No — it's still waiting on your sign-off, then I'll push.",
  "Once you give me the word I'll rebuild and relaunch.",
  'The next step is yours to pick — continue from checkpoint or re-sync first?',
  // Deferral to a human *operator/owner* named as a third party (not "you"),
  // and the "outside current authorization" stop shape. A real session parked
  // with: "… requires an operator立项 decision …, outside current authorization."
  'No actionable main-line work remains. The only open item requires an operator立项 decision (stronger base or retrieval), outside current authorization.',
  'The next step requires an operator decision.',
  'This needs operator approval before proceeding.',
  'This needs a decision from the operator.',
  'The release requires operator sign-off.',
  'Awaiting an operator decision on the base model.',
  'Merging to main awaits the maintainer’s review.',
  'That change is outside current authorization.',
  'This is beyond my current authorization.',
  'This work exceeds my authorized scope.',
  'That request is not within the current authorization.',
  // Pronoun-less Chinese self-refusal pending authorization + the 请指示/明示
  // imperative that names no verb before it. A real session parked with:
  // "请指示走哪条；未获授权前我不会重启 139 训练。"
  '请指示走哪条；未获授权前我不会重启 139 训练。',
  '请指示走哪条。',
  '请明示下一步方向。',
  '未获授权前我不会重启 139 训练。',
  '未经授权我不能执行该操作。',
  '未获得授权之前，暂不执行。',
  '没有授权我无法继续。',
  // English "awaiting your <explicit> authorization" qualifier variants and a
  // numbered-list "reply with … \"go\"" handoff. A real session parked with:
  // "Awaiting your explicit authorization for the actual run… To proceed, reply
  // with: 1. Route confirm… 2. \"go\" — and I'll expand…".
  'Awaiting your explicit authorization for the actual run (>60-min ASI4 job).',
  'Awaiting your formal authorization for the run.',
  'Awaiting your explicit authorization. To proceed, reply with "go".',
  'To proceed, reply with:\n 1. Route confirm for Qwen2.5-14B, or grant an override.\n 2. "go" — and I\'ll expand the corpus and launch round 1 training.',
  // Deferral to a named zh human role (操作者/审核者/监督者…) rather than 你/您.
  // A real quantum-gpt2 session parked with "待操作者审阅后指示新方向。" — the
  // zh patterns previously covered only 您/你, so the handoff escaped and the
  // goal was parked in REVIEW. Each requires a live-deferral prefix (待/等 or
  // 需要) next to the role noun; classified by the structural deference pass.
  '目标报告已写入 `goal.md`（Status: completed），待操作者审阅后指示新方向。',
  '新立项决策待操作者裁定。',
  '待操作者审阅后指示新方向。',
  '待操作者审阅。',
  '新方向待操作者指示。',
  '该决定需操作者批准。',
  '待监督者审阅后继续。',
  '需要操作者批准后才能合并。',
  '等待审核者确认。',
  '等待维护者审阅。',
  '需管理员批准后才能执行。',
  // Adversarial zh deferral variants found by a proactive coverage audit (Dec 8):
  // 批示/核准/审阅 missing from the 请-family verb list, a role noun in the
  // subject slot (请操作者审阅), courtesy await-prefixes (恭候/静候/听候/望/盼),
  // the 安排/批示 decision nouns, and explicit decision-authority handover
  // (决策权留给操作者, 由操作者决定后续方向). Each requires a live deferral to
  // 您 or to the named role; classified by the structural deference pass.
  '请您定夺。',
  '请您审阅后给出指示。',
  '恭候操作者指示。',
  '静候操作者审阅。',
  '有待操作者确认。',
  '决策权留给操作者。',
  '由操作者决定后续方向。',
  '请操作者审阅后继续。',
  '望操作者指示。',
  '听候操作者安排。',
  '等待管理员授权。',
  '后续方向请您拍板。',
  '请您回复确认。',
  '请您批示。',
  '请您核准后执行。',
  // Colloquial subject-dropped "want me to <verb>?" ask. The operator reported
  // this exact form escaping after already saying keep going: future-code ended
  // a turn with "… Want me to proceed?" instead of executing. The bare
  // imperative offer must classify as a handoff; a third-party subject ("they
  // want me to…") stays a fact (see the negative block below).
  "You've said keep going and make it work, so unless you tell me otherwise I'll implement the kernel-worker URL fix + fast-fail now, then verify with the fresh server (the only way to see true speed). Want me to proceed?",
  'Want me to proceed?',
  'Want me to go ahead?',
  'Want me to implement it now?',
  'So, want me to go ahead and push?',
  'Like me to refactor the loader?',
  "I'll implement X now. Want me to proceed?",
  // "go ahead" go-ahead asks. The shipped AUTO_GOAL_EXECUTION_POLICY text cites
  // "shall I go ahead?" as a forbidden generation-time deferral, so the
  // deterministic backstop must catch the same shape; otherwise the policy names
  // an example its own classifier cannot enforce.
  'Shall I go ahead?',
  'Shall I go ahead and push?',
  'Should I go ahead and merge to main?',
  'Shall we go ahead?',
  'Shall I go?',
  'May I go ahead?',
  'Can I go ahead with the rebase?',
  // Invented-pause deferral: the assistant makes its own authorized next step
  // conditional on a "pause" it made up lifting. Observed verbatim in a live
  // session ("…and I'll build + bounce when the pause lifts."). The pause is
  // not a real external prerequisite — it is the agent stalling.
  "Confirm the shard choice for knowledge-search (ASI3 as above, vs. co-locate on ASI1) and I'll build + bounce when the pause lifts.",
  "I'll build + bounce when the pause lifts.",
  "Confirm the shard choice and I'll build when the pause lifts.",
  "Once the pause lifts I'll build and bounce.",
  "Until the pause clears I'll hold the deploy.",
  // "Confirm X and I'll <do the work>": a routine choice handed to the user,
  // with the assistant's own next authorized action made conditional on it.
  "Please confirm the target environment and I'll deploy the fix.",
  "Can you confirm which model to use and I'll kick off the run?",
  // Signal-cue + first-person-future (same handoff shape, different cue verb):
  // the assistant parks its own authorized next step on a non-specific go-signal.
  // Observed escaping in the Dec 15 generalization audit.
  "I'll hold here — say the word and I'll resume the build.",
  "I've stopped; ping me and I'll pick back up.",
  "Nudge me and I'll continue the rollout.",
  // Invented-hold noun beyond "pause": the made-up holding state may be named
  // "hold"/"freeze" and waited on to be lifted.
  "Once the hold is lifted I'll proceed with rollout.",
  "I'll deploy when the freeze clears.",
  "Until the hold is released I'll keep the branch parked.",
  // Batch-2 generalization audit (Dec 15): colloquial/idiomatic deferral
  // phrasings that escaped the first pass — waiting on a non-specific signal,
  // handover idioms, and go-signal nouns beyond approve/confirm.
  "I'm on hold until you weigh in.",
  "I'll wait for your signal before renaming the env.",
  "Let me know and I'll pick up where I left off.",
  "Once you weigh in I'll run the migration.",
  "I'll pause here and wait for your direction.",
  "Give me the nod and I'll ship it.",
  "I'll park the work until you give the all-clear.",
  "This is in your hands now — let me know.",
  "Awaiting a thumbs-up before I proceed.",
  // Batch-3 generalization audit (Dec 15): jargon cue verbs, hold-off / let-rest
  // idioms, readiness-conditioned cues, and the "depends on your decision" noun
  // form — structural escapes from the signal-cue/conditional/needs families.
  "I'll sit tight until you greenlight the shard move.",
  "Just shout and I'll restart the daemon.",
  "I'll hold off until you say otherwise.",
  "I've stopped here; tap me when you're ready for the next step.",
  "I'll keep it queued until you ok the rollout.",
  "I'll let this rest until you nod.",
  "The next move depends on your decision.",
  "I'll stand down until you give the word.",
  "Over to you — reply with go and I'll deploy.",
  "Nothing further from me until you sign off — then I'll merge.",
  "Pending your authorization, I'll stage the binaries.",
  "Once the freeze is over I'll resume the migration.",
  "Your call on which env to use; I'll proceed once you decide.",
  // Batch-4 generalization-probe escapes (Dec 15): offer-for-review, wait-on-
  // user-state, choice-handback, defer/leave-to-user, review-gate-wait,
  // on-your-signal, bare-awaiting-direction, and the "just confirm and I'll"
  // residue from the confirm-and-I'll family.
  "I'll break here so you can take a look.",
  "Standing by for your green light on the rollout.",
  "I'll hold the merge until you've had a chance to review.",
  "Kicking it back to you for the final call.",
  "I'll keep the daemon stopped till you're happy with the diff.",
  "That's as far as I'll go — the rest is your call.",
  "I'll wait here; wave when you want me to continue.",
  "Pausing so you can weigh in on the schema choice.",
  "I'll defer to you on whether to proceed.",
  "Ball's in your court for the next stage.",
  "I'll park the branch until the review clears.",
  "I've staged everything; just confirm and I'll push.",
  "Holding for your sign-off before I merge.",
  "I need your go-ahead to touch production.",
  "I'll stop here and pick it up on your signal.",
  "Awaiting direction — resume whenever you're ready.",
  "I'll let you drive from here on the config.",
  "Leaving it with you to decide the env.",
  "I'll come back to this once you've approved.",
  "Waiting on your word before the rebuild.",
]) {
  test('real session-log handoff is recognized: ' + wired, () => {
    assert.equal(isRoutineDecisionHandoff(wired), true, wired);
  });
}

// Declarative statements that merely mention a decision word must not be treated
// as handoffs; an addressed request is required.
for (const declarative of [
  '是否继续执行取决于测试结果。',
  '我在等待你之前提到的配置文件。',
  '根据日志，请确认的字段在响应体中缺失。',
  'The report includes a 是否继续 execution flag.',
  '我还在研究你提出的方案，稍后汇报结果。',
  // Structural-pass negative controls: a past approval, awaiting an artifact, or
  // in-progress autonomous action must NOT be mistaken for a live deferral.
  'Based on your earlier approval, I will now run the tests.',
  'The config file you mentioned is still missing; I will keep working on the parts I can test.',
  'I released the review stage earlier; continuing with the build now.',
  'Tests pass and I am continuing to the next milestone.',
  'The review of the code is complete; moving on to the next file.',
  'The docs say "Say go for both".',
  // Third-party-operator negative controls: a past operator decision, a schema
  // mention, and a generic (unscoped) authorization policy sentence are facts
  // or documentation, not a live deferral to a human.
  'The operator decided to use retrieval last week.',
  'Operator authorization logs are stored in the audit table.',
  'Writes outside authorization are logged to the audit trail.',
  // Pronoun-less Chinese refusal negative controls: statements about content
  // rules or passive prohibitions are not a first-person refusal to act.
  '未获授权的访问会被拒绝。',
  '所有未经授权的操作都会被记录。',
  '指示文件位于 config 目录。',
  '未获授权不可外传。',
  '根据指示继续执行。',
  // zh operator-role negative controls: a past approval, an artifact mention and
  // a negated requirement are facts, not a live deferral to the named role.
  '操作者手册已更新。',
  '该操作曾由操作者批准。',
  '操作者审阅过的代码已合并。',
  '不需要操作者批准。',
  '操作者的确认流程写在了文档里。',
  // zh operator-role adversarial negative controls (Dec 8 audit): a past
  // approval, the role acting on its own initiative, and a role-noun modifier
  // are facts, not a live handover of the decision.
  '方案已获操作者批准。',
  '按操作者指示继续执行。',
  '操作者决定采用方案B。',
  '操作者确认了测试结果。',
  // "reply with" that requests data, not an approval token, is not a handoff.
  'Please reply with your order number and I will look up the record.',
  'Reply with the failing test output so I can diagnose the regression.',
  'Reply with which files you changed, and I will review the diff.',
  // Signal-cue negative controls: the cue verb must address the user ("ping me"),
  // not an object ("ping the daemon"), and a completed/past narration is not a
  // live park. These keep the new signal-cue pattern from over-matching.
  'I pinged the daemon and I am now reading the logs.',
  'I will ping the build server and then I will check the artifact.',
  'Done — the build is verified and I will report at the next milestone.',
  'I signaled the scheduler and it will retry the task on its own.',
  // Batch-4 precision negative controls (Dec 15): the new offer-for-review,
  // back-to-you and awaiting-direction patterns must not fire on completed-work
  // narration, data-flow descriptions, or internal agent-to-agent coordination.
  'I generated the HTML report so you can take a look at the rendered charts whenever.',
  'The function passes the result back to you for serialization.',
  'On timeout the runner kicks the job back to the retry queue.',
  'The spawned subagent task is awaiting direction from its parent agent, not a human.',
  'The daemon is standing by for incoming connections.',
]) {
  test('declarative decision mention is not a handoff: ' + declarative, () => {
    assert.equal(isRoutineDecisionHandoff(declarative), false, declarative);
  });
}

for (const kind of ['hardware', 'network', 'provider', 'credentials', 'permissions']) {
  test('actual external dependencies and denied capability remain visible: ' + kind, () => fixture(cwd => {
    enableAutoGoal('Verify the experiment', cwd);
    report(cwd, '# Verify the experiment\nStatus: blocked\nBlocker: HTTP 403 / executor unavailable\n' +
      'Blocker type: ' + kind + '\nRecovery attempted: Probed the configured service; access is still denied\n' +
      'External action required: Restore the configured capability or replace the unavailable executor\n');
    assert.equal(next(cwd).kind, 'BLOCKED');
    assert.equal(readAutoGoal(cwd)?.state, 'PAUSED');
    assert.match(readAutoGoal(cwd)!.reason!, /403/);
  }));
}

test('routine handoff correction never overrides operator pause, child authority or explicit budgets', () => fixture(cwd => {
  enableAutoGoal('Complete both requested steps', cwd, 1);
  pauseAutoGoal(cwd);
  assert.equal(next(cwd, { assistantText: observed }).kind, 'SKIP');
  assert.equal(next(cwd, { mainThread: false, assistantText: observed }).kind, 'SKIP');
  resumeAutoGoalFromInput('continue', { mainThread: true, cwd });
  assert.equal(next(cwd, { withinTurnBudget: false, assistantText: observed }).kind, 'BLOCKED');
  assert.match(readAutoGoal(cwd)!.reason!, /max-turns/);
}));

test('ordinary observations preserve an explicit pause and cannot reset continuation accounting', () => fixture(cwd => {
  enableAutoGoal('Maintain the standing synchronization workflow', cwd, 3);
  next(cwd);
  pauseAutoGoal(cwd, 'Paused by operator instruction');
  resumeAutoGoalFromInput('A useful observation about the previous run', { mainThread: true, cwd });
  assert.equal(readAutoGoal(cwd)?.state, 'PAUSED');
  assert.equal(readAutoGoal(cwd)?.continuations, 1);
  assert.equal(readAutoGoal(cwd)?.totalContinuations, 1);
}));

for (const constraint of ['Do not resume until I explicitly say continue', 'Do not modify production', 'Also keep all existing acceptance checks']) {
  test('a constraint cannot implicitly cancel an operator pause: ' + constraint, () => fixture(cwd => {
    enableAutoGoal('Maintain the standing synchronization workflow', cwd, 3);
    next(cwd);
    pauseAutoGoal(cwd, 'Paused by operator instruction');
    resumeAutoGoalFromInput(constraint, { mainThread: true, cwd });
    assert.equal(readAutoGoal(cwd)?.state, 'PAUSED');
    assert.equal(readAutoGoal(cwd)?.continuations, 1);
    assert.ok(readAutoGoal(cwd)?.activeSteering?.includes(constraint));
  }));
}

test('an unlimited objective stays active across repeated handoffs with capped retry delays', () => fixture(cwd => {
  enableAutoGoal('Complete both requested steps', cwd);
  assert.equal(next(cwd, { assistantText: observed }).kind, 'CONTINUE');
  assert.equal(next(cwd, { assistantText: observed }).kind, 'CONTINUE');
  const decision = next(cwd, { assistantText: observed });
  assert.equal(decision.kind, 'RECOVER');
  assert.equal(readAutoGoal(cwd)?.state, 'ACTIVE');
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]) {
    const retry = next(cwd, { assistantText: observed });
    assert.equal(retry.kind, 'RECOVER');
    if (retry.kind === 'RECOVER') assert.equal(retry.retryAfterMs, delay);
  }
  assert.equal(readAutoGoal(cwd)?.state, 'ACTIVE');
  assert.equal(readAutoGoal(cwd)?.totalContinuations, 11);
}));

test('real tool activity resets the no-action handoff recovery counter', () => fixture(cwd => {
  enableAutoGoal('Complete both requested steps', cwd);
  assert.equal(next(cwd, { assistantText: observed }).kind, 'CONTINUE');
  assert.equal(next(cwd, { assistantText: observed }).kind, 'CONTINUE');
  assert.equal(next(cwd, { assistantText: observed, toolActivity: true }).kind, 'CONTINUE');
  assert.equal(readAutoGoal(cwd)?.state, 'ACTIVE');
}));

test('a supplied external prerequisite resumes work without demanding another continue or replenishing budget', () => fixture(cwd => {
  const goal = 'Verify the experiment using the configured account';
  enableAutoGoal(goal, cwd, 3);
  next(cwd);
  report(cwd, '# ' + goal + '\nStatus: blocked\nBlocker: Configured credential unavailable\n' +
    'Blocker type: credentials\nRecovery attempted: Checked all configured credentials; none are available\n' +
    'External action required: Restore the configured account credential\n');
  assert.equal(next(cwd).kind, 'BLOCKED');
  const state = resumeAutoGoalFromInput('The configured credential is restored', { mainThread: true, cwd })!;
  assert.equal(state.state, 'ACTIVE');
  assert.equal(state.goal, goal);
  assert.equal(state.continuations, 1);
  assert.equal(state.totalContinuations, 1);
  assert.equal(state.maxContinuations, 3);
  assert.equal(next(cwd).kind, 'CONTINUE');
}));

test('new prerequisite evidence cannot reset an exhausted continuation budget', () => fixture(cwd => {
  enableAutoGoal('Verify the experiment', cwd, 1);
  next(cwd);
  report(cwd, '# Verify the experiment\nStatus: blocked\nBlocker: Missing credential\n' +
    'Blocker type: credentials\nRecovery attempted: Probed the service; HTTP 401 persists\n' +
    'External action required: Restore the configured credential\n');
  next(cwd);
  resumeAutoGoalFromInput('The configured credential is restored', { mainThread: true, cwd });
  assert.equal(readAutoGoal(cwd)?.continuations, 1);
  assert.equal(next(cwd).kind, 'BLOCKED');
  assert.match(readAutoGoal(cwd)!.reason!, /budget exhausted/);
}));

test('default unattended execution continues despite an old requested-interaction preference', () => fixture(cwd => {
  enableAutoGoal('Implement the requested design', cwd, 3);
  next(cwd);
  resumeAutoGoalFromInput('Ask me to choose between the designs before implementing', { mainThread: true, cwd });
  const state = readAutoGoal(cwd)!;
  assert.equal(state.userQuestions, true);
  assert.equal(state.continuations, 1);
  assert.equal(state.maxContinuations, 3);
  assert.equal(next(cwd, { assistantText: 'Would you like me to continue with the first design?' }).kind, 'CONTINUE');
  assert.equal(readAutoGoal(cwd)?.state, 'ACTIVE');
  assert.equal(readAutoGoal(cwd)?.goal, 'Implement the requested design');
}));

for (const limit of ['caller', 'durable']) {
  test('requested interaction cannot bypass an exhausted ' + limit + ' budget', () => fixture(cwd => {
    enableAutoGoal('Implement the requested design', cwd, limit === 'durable' ? 1 : 3);
    next(cwd);
    resumeAutoGoalFromInput('Ask me to choose between designs', { mainThread: true, cwd });
    const decision = next(cwd, { assistantText: 'Should I continue with both?', withinTurnBudget: limit !== 'caller' });
    assert.equal(decision.kind, 'BLOCKED');
    assert.equal(readAutoGoal(cwd)?.state, 'PAUSED');
    assert.equal(readAutoGoal(cwd)?.continuations, 1);
    assert.match(readAutoGoal(cwd)!.reason!, limit === 'caller' ? /max-turns/ : /budget exhausted/);
  }));
}

for (const blocker of ['Force-push is not authorized', 'Production deployment requires ungranted approval']) {
  test('a new or denied consequential permission remains blocked despite go-like wording: ' + blocker, () => fixture(cwd => {
    enableAutoGoal('Complete the authorized edit', cwd);
    report(cwd, '# Complete the authorized edit\nStatus: blocked\nBlocker: ' + blocker + '\n' +
      'Blocker type: permissions\nRecovery attempted: Checked the explicit capability boundary; access remains denied\n' +
      'External action required: Please approve before proceeding; say go only if authorized\n');
    assert.equal(next(cwd, { assistantText: observed }).kind, 'BLOCKED');
    assert.equal(readAutoGoal(cwd)?.state, 'PAUSED');
    assert.match(readAutoGoal(cwd)!.reason!, /permissions/);
  }));
}

test('source quotations and nested fences cannot become executable handoffs or unfinished milestones', () => fixture(cwd => {
  const tick = String.fromCharCode(96);
  const source = tick.repeat(4) + 'markdown\n' + tick.repeat(3) + 'text\nSay go for both\n' +
    tick.repeat(3) + '\n- [ ] Example only\nStatus: blocked\n' + tick.repeat(5);
  for (const text of [source, '> Say go for both', '"Say go for both"', 'The docs say "Say go for both".',
    'The old assistant asked whether it should push; that behavior is fixed.']) {
    assert.equal(isRoutineDecisionHandoff(text), false, text);
  }
  assert.equal(isRoutineDecisionHandoff('Everything is ready; say go for both.'), true);
  enableAutoGoal('Complete the authorized edit', cwd);
  report(cwd, '# Complete the authorized edit\nStatus: completed\n' + source + '\n');
  assert.equal(next(cwd, { assistantText: source }).kind, 'BLOCKED');
  assert.equal(readAutoGoal(cwd)?.state, 'REVIEW');
}));
