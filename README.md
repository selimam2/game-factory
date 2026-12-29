# Game Factory

Game Factory turns a one-line idea into a playable mobile game: AI agents design it, build it, test it on a simulated phone and fix what they find. It also handles much of the release work, including iOS cloud builds, App Store listings and a shared leaderboard backend on AWS.

```mermaid
flowchart LR
    idea([Idea or feature request]) --> D[Designer agent]
    D -- "design doc / feature spec" --> E[Engineer agent]
    E -- "code, committed to a branch" --> P[Automated playtest<br/>headless Chrome, 390×844 touch]
    P -- "report.json + screenshots" --> Q[QA / fixer agent]
    Q -- "FIXED: test again, up to 3 QA rounds" --> P
    Q -- "PASS or FAIL" --> G{Gate}
    G -- "new game, all green" --> M[Merge to main]
    G -- "feature, or not green" --> H[Human review]
    H -- accept --> M
    H -- "request changes" --> E
```

## Games made with it

| Game | What it is | |
|---|---|---|
| **Glimflip** | One-tap wall-switching climber with an endless mode and a daily challenge | [App Store](https://apps.apple.com/us/app/glimflip/id6846628209) |
| **Solar Rift** | One-thumb space survival game with six ships | [App Store](https://apps.apple.com/us/app/solar-rift/id6847380189) |

## Who wrote what

I designed the pipeline: the stages, the contracts between agents, the pass/fail gate and the release flow. AI agents wrote much of the code in this repository, and most commits carry a `Co-Authored-By: Claude` line. In a pipeline run, the agents also write each game's design doc and code.

## How it works

### Agents hand work over through files and git

The agents never talk to each other. Each one runs as a separate headless CLI process (Codex or Claude Code), and the orchestrator in [`lib/factory.js`](lib/factory.js) runs them in order.

1. Every job gets its own branch and git worktree, so two jobs can run at once without touching each other's files. Only one job runs per game at a time.
2. The **designer** writes `docs/design.md`, or a feature spec, with numbered acceptance criteria.
3. The **engineer** reads that document and the technical contracts in [`template/CLAUDE.md`](template/CLAUDE.md), then writes the game.
4. The **QA agent** gets the playtest report, the screenshots and the spec. It fixes problems in the code and must end with `VERDICT: PASS`, `FIXED` or `FAIL <reason>`, which the orchestrator parses.

The orchestrator commits after each stage, so every handoff can be inspected in git. The prompts are in [`prompts/`](prompts).

### The playtest decides pass or fail

[`lib/playtest.js`](lib/playtest.js) opens the game in headless Chrome as a 390×844 touch device. It taps and swipes without knowing the rules, and samples the game's state through a small hook every game must expose, `window.__factory.getState()`.

- **Failures block the job.** Examples: a runtime error, sideways overflow, a Play button that doesn't start a run, state that doesn't change during play, or ads that return after buying Remove Ads.
- **Warnings don't block.** Examples: slow loading, small tap targets, or a run that doesn't end when the player goes idle. The QA agent is told to fix the ones that reflect a real problem.

The playtest passes only with zero failures. When QA reports a fix, the playtest runs again to verify it. A new game merges automatically only if the last playtest passed and QA didn't report a blocker. Features always wait for a person.

### A job resumes after a crash

Each job's stages and QA rounds are saved to `data/state.json` as they change.

- **The server stops:** on the next start, unfinished jobs go back in the queue. Completed stages are skipped, and the interrupted stage starts again in the same worktree.
- **An agent hits a usage limit:** the job pauses instead of failing. **Resume** continues it, with the other agent if you switch.
- **An agent crashes:** the job is marked failed with its finished work kept, and can be resumed.

[`test/recovery.js`](test/recovery.js) covers a usage limit, a provider switch and a crash during the build. It checks that the design stage isn't run twice. The automatic re-queue after a server stop has no test yet.

### Purchases are checked by the store, not by AWS

Each game sells one item, Remove Ads. **The AWS backend does not check purchases.** An earlier version did: a Lambda verified each transaction with Apple or Google and stored it as a claim on the player's account. I replaced that with a simpler rule: the player's App Store or Google Play account is the only proof of ownership.

- On iOS, the app reads StoreKit 2 entitlements at launch and caches the result for offline play. After a refund, the entitlement is gone at the next launch and ads return.
- The old `POST /claims` endpoint answers `410 Gone`.

The client code is in [`template/www/src/monetization.js`](template/www/src/monetization.js).

### What the AWS backend does

One Lambda and one DynamoDB table, defined in [Terraform](backend/aws/terraform/main.tf), serve accounts and leaderboards for every game.

- Phones start as guests and authenticate with a device token. Only the token's SHA-256 hash is stored, and passwords are hashed with scrypt.
- Conditional writes keep usernames and emails unique.
- A daily schedule archives closed leaderboards to S3.
- The function URL is public, so reserved concurrency limits how much can run at once.

See [backend/README.md](backend/README.md) for the API and data model.

## Known limits

- Leaderboard scores are trusted from the client, so a modified app could submit a false one.
- The playtest checks that a game works, not that it's fun. That still takes a person.
- It runs on one machine, with job state in a JSON file rather than a database.

## Run it

You need Node 20+, Git, Chrome or Edge, and a signed-in Codex or Claude Code CLI.

```
npm install
npm start      # dashboard at http://localhost:4321
npm test       # no agents or cloud accounts needed
```

- [Setup and operation](docs/setup.md): agents, configuration, Android and iOS builds, code layout
- [Releasing a game](docs/releasing.md): release checks and App Store Connect automation
