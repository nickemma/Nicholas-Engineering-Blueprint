# Security controls you built

Use this page when a design calls for a security control. Name the operation you need to protect, then point to the lab evidence that shows what the control does.

| Control | Where you built it | Evidence to point to |
|---|---|---|
| Audit logs | [Verify a record against a signed checkpoint](../../3-tracks/storage-engines/04-integrity-and-encryption/lessons/04-check-a-signed-merkle-root.md) and [keep an independent witness](../../3-tracks/storage-engines/04-integrity-and-encryption/lessons/05-keep-an-independent-witness-head.md). | An inclusion proof verifies the original record and rejects a changed one. After a restart, the witness accepts an extension and rejects a signed rollback or conflicting history. |
| Access reviews | [Review workload and database access](../../3-tracks/shared-units/tenancy-and-abuse-control/lessons/10-review-who-can-reach-what.md). | Compare the before-and-after inventories. Unused Secrets are gone, and the API completes a job using its own login with only the grants found in its code. |
| Least privilege | [Give the delivery task a narrow IAM role](../../3-tracks/shared-units/aws-and-terraform/lessons/03-scoped-iam.md). | The Terraform plan shows that the task can receive and delete messages only on the delivery queue. The execution role holds the permissions the platform needs to start the container. |
| Key rotation | [Rotate token-signing keys with overlap](../../3-tracks/shared-units/tenancy-and-abuse-control/lessons/03-rotate-signing-keys-with-overlap.md). | The test accepts tokens signed by both keys during overlap, then verifies that the retired key is refused. Skipping the verifier refresh causes new tokens to fail with an unknown key ID. |
| Change approval | [Promote the reviewed canary by digest](../../3-tracks/shared-units/kubernetes-and-delivery/lessons/06-build-once-and-promote-by-digest.md#step-6-promotion-as-a-script). | The script verifies the supplied digest and checks that the ready canary is running it before updating stable. The delivery gate shows that an unready candidate leaves stable unchanged. |
