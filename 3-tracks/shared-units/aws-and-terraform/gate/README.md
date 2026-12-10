# AWS and Terraform gate

From the lesson scratch directory, run `bash "$blueprint/3-tracks/shared-units/aws-and-terraform/gate/run.sh" "$PWD"`. Terraform uses the locked provider schema. For offline initialization, point `SWITCHYARD_AWS_PLUGIN_DIR` at a local mirror with the pinned provider. Terraform spawns a local provider subprocess, which needs permission to open a local socket.

The gate validates the deployment, CI identity and regional recovery configurations. Mocked plans check both deployment phases, CI trust, backup and image replication, and restoring from the newest available or a fixed recovery point. The local SQS fixture verifies receipt handling and models redelivery. A temporary variant with widened database ingress must fail the specific policy assertion. [Reference capture](../evidence/gate.txt)
