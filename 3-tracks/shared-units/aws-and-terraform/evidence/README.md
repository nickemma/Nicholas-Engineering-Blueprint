# AWS and Terraform · Evidence

The gate was recaptured on 2026-12-10 with Terraform 1.15.8, AWS provider 6.66.0, and Go 1.27.4. The [gate capture](gate.txt) shows validation, the mock deployment and restore plans, CI trust, regional replication, the SQS receipt test, and the expected failure of the widened-ingress variant.

The [clean lesson replay](replay.txt) rebuilt the unit and ran its checks from a new scratch directory.

## Lesson captures

[lessons/](lessons/) holds the runs the lessons quote, captured on 2026-12-01 with Terraform 1.15.8, AWS provider 6.66.0 and Go 1.26.6, with no AWS credentials. The configuration was built in six stages, one per lesson. Lessons 01–05 read plans through a `peek.tftest.hcl` test with a mocked provider, and lesson 06 removes it. `iam.tf`'s database-secret policy arrives in lesson 04, with the database it names.

- `walkthrough.txt`: every command the lessons show:
  - lesson 01's fresh `init`, and the validation refusing `0.0.0.0/0` and an image tag;
  - lesson 02's plan failing without credentials (9 s spent trying the EC2 metadata service), the 35-resource plan, and the database rule opened to the internet validating without complaint;
  - lesson 03's delivery policy, readable once the queue ARNs are overridden;
  - lesson 03's CI identity (step 6, added 2026-12-09): `init` reusing `infra/`'s provider, the trust tests, the trust policy in the plan, and the test failing when the trust is loosened to `StringLike` with `*`;
  - lesson 04's service counts, database and container definition, plus the regional replication and latest-point restore plans captured on 2026-12-10;
  - lesson 05's queue test, and the same test failing with the delete moved before the handler.
- `gate.txt` (above) was recaptured from the staged final code.

Changes during the original 2026-12-01 rebuild:

- **Comments.** Seven comments in `ecs.tf` and `alarms.tf` referred to steps, a Helm hook and a game day from an older version of the Blueprint. Two were wrong:
  - one said releases "replace tasks without dropping below the desired count", when 0%/100% does the opposite, on purpose;
  - one said an output "prints the command".
- **Whitespace.** A double blank line in `iam.tf` became a single one.

Findings while building the lessons:

- **With no resources, `plan` needs no credentials.** It only logs in to AWS once there's something to ask about.
- **A test file's `variables` override `-var`.** Validation refusals have to be shown with `plan`, not `test`.
- **An overridden resource gets invented values** for its other computed attributes (`url = "0nnkw1mt"`).
- **The CI trust test needed a fixed ARN for the OIDC provider**, for the same reason: the trust policy is built from it.
- **The extension tests needed fixed identities** for every ARN and ID they compare. Without them, Terraform reports `Unknown condition value`.

The extension reference (a `notices` queue and a NAT gateway per zone, 75 resources) passed its own tests and lesson 06's. Copies with the delivery policy opened to `*`, or both task subnets routed through one NAT, each failed the intended assertion. The reference isn't published.

