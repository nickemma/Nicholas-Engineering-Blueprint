# 01 Read what Terraform intends to change

> Shared unit: AWS and Terraform · Time: ~3 h · Builds on: 00

## The problem

Clicking through the AWS console to build a network, a load balancer and a database works once. Then someone asks: what exactly is running? Why is this port open? Can you build the same thing again for staging? Was that change reviewed? Nobody can say, because the only record is the infrastructure itself.

**Infrastructure as code** fixes that. You write what should exist in files, review them like any code, and a tool makes reality match. Terraform is that tool, and its central idea is three steps:

1. You **declare** what you want: "a VPC with this address range", "a database that isn't public".
2. Terraform **plans**: it compares your declaration with what exists and lists every action it would take.
3. Only if the plan is right do you **apply** it.

Step 2 is the safety net, and this unit is mostly about reading it. A plan that says `+ cidr_ipv4 = "0.0.0.0/0"` on a database rule is a public database, caught on paper.

## The mental model

~~~text
your .tf files ──┐
                 ├── terraform plan ──→ "+ create / ~ change / - destroy" ──→ you review ──→ terraform apply
state ───────────┘      (provider asks AWS what exists)
~~~

Three things Terraform keeps track of:

- **The configuration**: your `.tf` files, in version control.
- **The lock file**, `.terraform.lock.hcl`: the exact provider version and its checksums, so everyone runs the same code. Also in version control.
- **The state**: Terraform's record of which real resources it manages, with their IDs and attributes. It can contain sensitive values, so it is **not** in version control. Real teams store it in a protected backend, such as an S3 bucket with locking.

A **provider** is the plugin that knows one platform's API. `hashicorp/aws` knows every AWS resource type: its attributes, which are required, and how to create it.

## The pattern

**Pin the tool and the provider, validate inputs at the boundary, and read every plan before it can change anything.** Inputs that would be dangerous, such as an image without a fixed digest or a client range of "everyone", are refused by the variable itself, before any plan exists.

## Build it

### Step 1: Pin Terraform and the provider

Create `infra/versions.tf`:

<!-- file: infra/versions.tf -->
~~~hcl
terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.66.0"
    }
  }
}
provider "aws" {
  region = var.region
  default_tags {
    tags = { project = "switchyard-lab", managed-by = "terraform" }
  }
}
~~~

- `required_version` refuses Terraform older than 1.10.
- `required_providers` names the AWS provider and pins it to exactly `6.66.0`. Provider releases change behaviour, so an exact pin means the plan you review is the plan everyone gets.
- The `provider "aws"` block configures it: the region comes from a variable, and `default_tags` puts `project` and `managed-by` tags on every resource that supports tags, so you can find (and bill) everything this stack creates.

Create the lock file, `infra/.terraform.lock.hcl`:

<!-- file: infra/.terraform.lock.hcl -->
~~~hcl
# This file is maintained automatically by "terraform init".
# Manual edits may be lost in future updates.

provider "registry.terraform.io/hashicorp/aws" {
  version     = "6.66.0"
  constraints = "6.66.0"
  hashes = [
    "h1:hBEaeBm9nm7A/u1nnD0nfolTPP55/BoKRFWk8zG8/fk=",
    "zh:156fe7164a3d26ef6b35734c43e99fb198df90575ed897d1182b8e930b8cd523",
    "zh:1af52b22b35be00f8d16e3ebebff9fa699ec4db2ef69e6032ba5c536f80c03d9",
    "zh:2545a8478bd551fdc9694f6cc1a1ad24617f6736f8bde0ad6cae90987c65380f",
    "zh:4070db1ee369ccb41cb610bfd887386bc0a9b9ecad60aeb4dbce58443d2519dd",
    "zh:53da7d3c1840ef875c7d34e967732502a64fe677af0e78824773d4c15a8fe740",
    "zh:576a93a28bf611a4de2a2e6ced697a41d5126b8fd31d30782b16797e410a9706",
    "zh:58fed5fa9a033355b9d4f3092c817b70d934100e0d8678d6e4c93f3c9493d4e4",
    "zh:6a9ca2f24e2ee9156dd785d159a850b35d190e9cf7eca21cb9582970c2db80cd",
    "zh:729edd30f99cc16009deba5c013265b0c81eda261a3d0821cbd011d3287fd230",
    "zh:7ae460049b75bd4aefee465ef7c53a01ac2df46d4d3e3ac00824afa8b5cb83fb",
    "zh:9051fa85c8034ade8a57a5c6f232fd33da28f3800bb5aa40bc8625dbc5e27632",
    "zh:906547e4319805e7acf7fbdf2bac28a4b1a7370790a2a430c7adb1b29bb934eb",
    "zh:998f27410a66158a35ee5ed142c27e5b21fe8601941da55da2157f8042d6dcca",
    "zh:9b12af85486a96aedd8d7984b0ff811a4b42e3d88dad1a3fb4c0b580d04fa425",
    "zh:9c1804eff1dda0446dc2d215231015bb65a2fc6c3b7ba24584fe45f1ddd3fa9f",
    "zh:b03ff5efdee310502aaaeb460144dc059bce72a0d8217e6b989099ef8aef9283",
  ]
}
~~~

`terraform init` normally writes this. The `h1:` and `zh:` hashes are checksums of the provider package for different platforms; `init` refuses a download that doesn't match. It's here in full so your init uses exactly what the lessons used.

### Step 2: Keep the dangerous files out of Git

Create `infra/.gitignore`:

<!-- file: infra/.gitignore -->
~~~text
.terraform/
*.tfstate
*.tfstate.*
terraform.tfvars
*.tfplan
~~~

- `.terraform/` is the downloaded provider: 820 MB, and rebuilt by `init`.
- `*.tfstate` is the state, and `*.tfstate.*` its backups.
- `terraform.tfvars` is where you'd put real inputs, such as your account's certificate or your email.
- `*.tfplan` is a saved plan, which contains the values it would apply.

### Step 3: Declare the inputs

Create `infra/variables.tf`:

<!-- file: infra/variables.tf -->
~~~hcl
variable "region" {
  description = "AWS region to build in."
  type        = string
  default     = "us-east-1"
}

variable "availability_zones" {
  description = "Two zones in the region. Named here rather than looked up, so plan works offline."
  type        = list(string)
  default     = ["us-east-1a", "us-east-1b"]
  validation {
    condition     = length(var.availability_zones) == 2
    error_message = "Give exactly two availability zones: the load balancer and the database subnets need two."
  }
}

variable "image" {
  type = string
  validation {
    condition     = can(regex("@sha256:[a-f0-9]{64}$", var.image))
    error_message = "Use a pinned image digest."
  }
}
variable "migration_image" {
  type = string
  validation {
    condition     = can(regex("@sha256:[a-f0-9]{64}$", var.migration_image))
    error_message = "Use a pinned migration image digest."
  }
}
variable "certificate_arn" {
  type = string
}
variable "services_enabled" {
  type    = bool
  default = false
}
variable "alert_email" {
  type    = string
  default = ""
}
variable "monthly_budget_usd" {
  type    = number
  default = 50
}
variable "deletion_protection" {
  type    = bool
  default = false
}
variable "client_cidr" {
  type        = string
  description = "IPv4 CIDR permitted to reach the public HTTPS listener."
  validation {
    condition     = can(cidrnetmask(var.client_cidr)) && !endswith(var.client_cidr, "/0")
    error_message = "Supply a specific approved IPv4 client range."
  }
}
~~~

Each `variable` is an input. Some have defaults; the rest must be supplied. The interesting ones have **validation**:

- `availability_zones` must be exactly two. An availability zone (AZ) is a separate data centre within a region; the load balancer and the database both need subnets in two of them. The zones are named rather than looked up, so a plan works without asking AWS.
- `image` and `migration_image` must end in `@sha256:` and 64 hex characters: an **image digest**, the content hash of one exact image. A tag such as `:latest` can point at different images on different days, so the plan you reviewed wouldn't pin what runs.
- `client_cidr` is the address range allowed to reach the load balancer. It must be a valid CIDR and must **not** end in `/0`, which would mean "the entire internet".
- `services_enabled` starts the services at zero tasks; lesson 04 explains why. `deletion_protection` is off for a lab, and on for anything real.

### Step 4: A plan you can read offline

`terraform plan` asks AWS what already exists, so it needs credentials. To read plans without an account, you'll use Terraform's **test** framework, which can replace the provider with a **mock**. The mock still uses the AWS provider's real schema, so a misspelt attribute or a wrong type still fails. But it answers every question itself and invents IDs and other values that AWS would normally assign.

Create `infra/tests/peek.tftest.hcl`:

<!-- file: infra/tests/peek.tftest.hcl -->
~~~hcl
# A look at the plan, offline. The mock provider stands in for AWS, so no
# account or credentials are needed. Lesson 06 replaces this file.
mock_provider "aws" {
  override_during = plan
  mock_resource "aws_db_instance" {
    defaults = {
      address            = "switchyard.example.internal"
      master_user_secret = [{ secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:fixture" }]
    }
  }
}

variables {
  image           = "123456789012.dkr.ecr.us-east-1.amazonaws.com/switchyard@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  migration_image = "123456789012.dkr.ecr.us-east-1.amazonaws.com/switchyard-migrations@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/fixture"
  client_cidr     = "198.51.100.10/32"
}

run "peek" {
  command = plan
}
~~~

- `mock_provider "aws"` replaces the real provider in this test. `override_during = plan` makes the mock fill in values during planning, rather than leaving them all as "known after apply". The `aws_db_instance` defaults give the database (lesson 04) an address and a secret ARN, because other resources are built from them.
- `variables` supplies the required inputs, with fixture values: a fake account number and digest, and `198.51.100.10/32`, an address from a range reserved for documentation.
- `run "peek"` with `command = plan` plans and stops. Nothing is ever applied.

You'll keep this file until lesson 06, which replaces it with the real tests.

### Step 5: Initialise, validate, plan

~~~bash
terraform -chdir=infra init
terraform -chdir=infra validate
~~~

~~~text
Initializing the backend...

Initializing provider plugins...
- Reusing previous version of hashicorp/aws from the dependency lock file
- Installing hashicorp/aws v6.66.0...
- Installed hashicorp/aws v6.66.0 (signed by HashiCorp)

Terraform has been successfully initialized!
Success! The configuration is valid.
~~~

`init` read the version from the lock file, downloaded the provider (this takes a minute), and checked its signature. `validate` checks the configuration is internally consistent: names, types, references. `-chdir=infra` runs each command as if from inside `infra/`. Now peek:

~~~bash
terraform -chdir=infra test -verbose
~~~

~~~text
tests/peek.tftest.hcl... in progress
  run "peek"... pass

No changes. Your infrastructure matches the configuration.

Terraform has compared your real infrastructure against your configuration
and found no differences, so no changes are needed.

tests/peek.tftest.hcl... tearing down
tests/peek.tftest.hcl... pass

Success! 1 passed, 0 failed.
~~~

There are no resources yet, so the plan is empty. `-verbose` is what prints the plan; lesson 02 fills it.

### Step 6: Let validation refuse bad inputs

A real `terraform plan` works here too while there are no resources to ask AWS about. Use it to try two bad inputs. First save the good fixture values in a shell variable:

~~~bash
V='-var image=123456789012.dkr.ecr.us-east-1.amazonaws.com/switchyard@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -var migration_image=123456789012.dkr.ecr.us-east-1.amazonaws.com/switchyard-migrations@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -var certificate_arn=arn:aws:acm:us-east-1:123456789012:certificate/fixture -var client_cidr=198.51.100.10/32'
terraform -chdir=infra plan -input=false $V -var client_cidr=0.0.0.0/0
~~~

~~~text
Planning failed. Terraform encountered an error while generating this plan.

Error: Invalid value for variable

  on variables.tf line 50:
  50: variable "client_cidr" {
    ├────────────────
    │ var.client_cidr is "0.0.0.0/0"

Supply a specific approved IPv4 client range.

This was checked by the validation rule at variables.tf:53,3-13.
~~~

The last `-var` wins, so `client_cidr` was `0.0.0.0/0`, and the variable refused it. Now an image tag instead of a digest:

~~~bash
terraform -chdir=infra plan -input=false $V -var image=switchyard:latest
~~~

~~~text
Planning failed. Terraform encountered an error while generating this plan.

Error: Invalid value for variable

  on variables.tf line 17:
  17: variable "image" {
    ├────────────────
    │ var.image is "switchyard:latest"

Use a pinned image digest.

This was checked by the validation rule at variables.tf:19,3-13.
~~~

Refused before anything was planned. One thing to know about tests: values set in a test file's `variables` block **win over** `-var` on the command line. So these refusals have to be tried with `plan`, not with `test`. Later lessons use `test -var` only for inputs the peek file doesn't set.

## Check it

1. Which of these belong in Git: `.terraform.lock.hcl`, `terraform.tfstate`, `.terraform/`, `variables.tf`? Why?
2. Why does `image` insist on a digest rather than a tag?
3. What does the mock provider check, and what can't it tell you?

<details>
<summary>Answers</summary>

1. The lock file and `variables.tf`, yes: they define what everyone builds with. The state, no: it can contain sensitive values, and it belongs in a protected backend. `.terraform/`, no: it's 820 MB of downloaded provider that `init` recreates.
2. A tag is a movable name: `:latest` today and `:latest` tomorrow can be different images. A digest is the hash of one exact image, so the plan you review and the container that runs are guaranteed to match.
3. It checks your configuration against the real AWS provider schema: attribute names, types, required arguments, references. It can't tell you anything AWS itself decides: whether a name is taken, whether your account has a quota left, whether the certificate exists, or how a service really behaves. That's what the optional cloud exercise is for.

</details>

This proves the provider is pinned, the inputs refuse dangerous values, and you can read a plan without an account. There's nothing to plan yet: lesson 02 adds the network.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `Error: Unsupported Terraform Core version` | Terraform older than 1.10 | Upgrade Terraform |
| `the cached package ... does not match any of the checksums` | The lock file was mistyped | Copy it again exactly |
| `init` takes minutes or fails on download | The provider is about 820 MB | Retry on a better connection; it's downloaded once per directory |
| A refused input passes with `terraform test -var ...` | The test file's `variables` block overrides `-var` | Try refusals with `terraform plan` |
| `Error: No configuration files` | You ran from the wrong directory | Run from `~/blueprint/aws`, with `-chdir=infra` |

Read more: Terraform documentation, [Core workflow](https://developer.hashicorp.com/terraform/intro/core-workflow), [Dependency lock file](https://developer.hashicorp.com/terraform/language/files/dependency-lock), and [Mocks in tests](https://developer.hashicorp.com/terraform/language/tests/mocking).
