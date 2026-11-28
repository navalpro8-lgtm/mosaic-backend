# Agent Context Index: mosaic-backend

- **Last updated:** 2026-11-28
- **Purpose:** what an agent or developer reads first before changing this repo.
- **Refs:** #220. It supersedes the July 6 index in #221, which was merged only into `audit/july6-docs-code-conformance` and not into `staging`.

## Read this first

1. [README.md](README.md) is the documentation home and current production posture.
2. [MVP_BACKEND_PROGRAM_STATUS.md](MVP_BACKEND_PROGRAM_STATUS.md) lists deployed SHAs and open backend work.
3. [AGENT_WORKFLOW.md](AGENT_WORKFLOW.md) and [BACKEND_LLM_INSTRUCTIONS.md](BACKEND_LLM_INSTRUCTIONS.md) cover how agents work in this repo.
4. Read the GitHub issue you are working on in full. It defines scope, acceptance criteria and verification.

## Current release posture

- **Branches:** `staging` is the integration branch, and `main` is production. Open PRs into `staging`. Promotion to `main` is a separate, owner-approved release step.
- **Isolated staging exists.** The July 6 docs below say there was "no true staging" and that UAT ran in controlled production. That was true in July and is now **historical**. Current staging coordination, owners and QA gates are tracked in the frontend issue [Digital-Builders-757/mosaic-biz-frontend-launch#498](https://github.com/Digital-Builders-757/mosaic-biz-frontend-launch/issues/498).
- Nothing is launch-approved without written owner sign-off.

## Agent rules

1. Use one branch per issue, and don't bundle unrelated fixes.
2. Don't touch Stripe, webhook mounting order, payment intents, Connect payouts or subscription logic unless the issue explicitly requires it.
3. Keep `GET /api/featured-products` as the canonical featured route. Never add `/api/products/featured`.
4. Never commit secrets, env values, tokens, keys, DSNs or signed URLs. Refer to env vars by name only ([release/ENVIRONMENT_VARIABLES_NAMES_ONLY.md](release/ENVIRONMENT_VARIABLES_NAMES_ONLY.md)).
5. Keep fixture identities, emails, Stripe IDs and amounts out of GitHub text.
6. After your PR, update the issue and any affected docs in the same pass.

## July 6 UAT and audit documents (historical evidence)

Parent epic: #211, child issues #212–#220.

| Document | What it is |
| --- | --- |
| [uat/JULY_6_PRODUCTION_UAT_CHECKLIST.md](uat/JULY_6_PRODUCTION_UAT_CHECKLIST.md) | Production UAT checklist: tester steps, safeguards and evidence requirements for the 15 QA items |
| [uat/JULY_6_UAT_TESTER_HANDOFF.md](uat/JULY_6_UAT_TESTER_HANDOFF.md) | Tester handoff |
| [uat/JULY_6_RELEASE_READINESS_SUMMARY.md](uat/JULY_6_RELEASE_READINESS_SUMMARY.md) | Release readiness summary |
| [audit/JULY_6_DOCS_TO_CODE_CONFORMANCE_AUDIT.md](audit/JULY_6_DOCS_TO_CODE_CONFORMANCE_AUDIT.md) | Docs-to-code conformance audit: findings and follow-up work orders FW-1 to FW-9 |
| [audit/JULY_6_BACKEND_IMPLEMENTATION_TRACE.md](audit/JULY_6_BACKEND_IMPLEMENTATION_TRACE.md) | Backend implementation evidence for each QA area |
| [audit/JULY_6_CROSS_REPO_ROUTE_CONTRACT_TRACE.md](audit/JULY_6_CROSS_REPO_ROUTE_CONTRACT_TRACE.md) | Cross-repo route/API contract table |
| [release/JULY_6_CONTROLLED_PRODUCTION_UAT_PLAN.md](release/JULY_6_CONTROLLED_PRODUCTION_UAT_PLAN.md) | Release/readiness plan: the controlled production UAT plan and its safeguards |
| [release/STAGING_ENVIRONMENT_AUDIT.md](release/STAGING_ENVIRONMENT_AUDIT.md) | Staging environment audit as of July (superseded by the isolated staging in #498) |

If a historical doc conflicts with current code, [MVP_BACKEND_PROGRAM_STATUS.md](MVP_BACKEND_PROGRAM_STATUS.md) or runtime proof, trust the current source. Update or link the stale doc rather than copying its old conclusion forward.
