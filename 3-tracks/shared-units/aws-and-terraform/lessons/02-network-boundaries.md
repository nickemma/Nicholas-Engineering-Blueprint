# 02 Put the load balancer at the network boundary

> Shared unit: AWS and Terraform · Time: ~5 h · Builds on: 01

## The problem

On your laptop, everything could talk to everything: the API, the worker and PostgreSQL were all on `localhost`. In the cloud that default would be a disaster. A database reachable from the internet is found by scanners within minutes, and then it's only as safe as its password.

So the first thing to design is **who can reach what**. For Switchyard the answer is short:

- The internet reaches **one** thing: a load balancer, over HTTPS, and only from an approved address range.
- The load balancer reaches the **API**, on port 8080.
- The **worker** reaches the API's private gRPC port, 9090.
- Only the API reaches **PostgreSQL**, on 5432.
- Nothing else reaches anything.

This lesson writes that down as a network and firewall rules, then reads the plan to check it.

## The mental model

~~~text
internet ──443──▶ [ALB]  public subnets (10.20.0-1.x)
                    │ 8080
                    ▼
               [API task] ◀──9090── [worker task]    task subnets (10.20.20-21.x), out via NAT
                    │ 5432
                    ▼
               [PostgreSQL]                           database subnets (10.20.10-11.x), no route out
~~~

The AWS pieces:

- A **VPC** (virtual private cloud) is your private network inside AWS, here `10.20.0.0/16`.
- **Subnets** split it into smaller ranges, each in one availability zone. A subnet is "public" only if its **route table** sends internet traffic to an **internet gateway**.
- Tasks in private subnets still need to reach out, to pull images and call AWS APIs. A **NAT gateway** in a public subnet lets them make outbound connections without being reachable from outside.
- A **security group** is a stateful firewall around a group of resources. Stateful means a reply to an allowed request is allowed back automatically. Rules can name **another security group** as the source ("the API's tasks") instead of addresses, so they keep working as tasks come and go with new IPs.
- An **application load balancer** (ALB) accepts HTTPS, ends the TLS, and forwards plain HTTP to healthy targets.

## The pattern

**Expose one entry point, put everything else in private subnets, and write every allowed connection as a rule between security groups.** If a connection isn't written down, it's refused. Then read the plan, rule by rule, against the diagram.

## Build it

### Step 1: The network

Create `infra/network.tf`:

<!-- file: infra/network.tf -->
~~~hcl
resource "aws_vpc" "main" {
  cidr_block           = "10.20.0.0/16"
  enable_dns_hostnames = true # RDS endpoints are DNS names
  tags                 = { Name = "switchyard" }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
}

resource "aws_subnet" "public" {
  count             = 2
  vpc_id            = aws_vpc.main.id
  availability_zone = var.availability_zones[count.index]
  cidr_block        = cidrsubnet(aws_vpc.main.cidr_block, 8, count.index) # 10.20.0.0/24, 10.20.1.0/24
  tags              = { Name = "switchyard-public-${count.index}" }
}

resource "aws_subnet" "private" {
  count             = 2
  vpc_id            = aws_vpc.main.id
  availability_zone = var.availability_zones[count.index]
  cidr_block        = cidrsubnet(aws_vpc.main.cidr_block, 8, 10 + count.index) # 10.20.10.0/24, 10.20.11.0/24
  tags              = { Name = "switchyard-private-${count.index}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
}

resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# Security groups are stateful firewalls around each kind of resource.
# Rules name other groups, not addresses: "the API's tasks", whatever IPs
# they have today.
resource "aws_security_group" "alb" {
  name   = "switchyard-alb"
  vpc_id = aws_vpc.main.id
}

resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv4         = var.client_cidr
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "alb_to_api" {
  security_group_id            = aws_security_group.alb.id
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = 8080
  to_port                      = 8080
  ip_protocol                  = "tcp"
}

resource "aws_security_group" "api" {
  name   = "switchyard-api"
  vpc_id = aws_vpc.main.id
}

resource "aws_vpc_security_group_ingress_rule" "api_from_alb" {
  security_group_id            = aws_security_group.api.id
  referenced_security_group_id = aws_security_group.alb.id
  from_port                    = 8080
  to_port                      = 8080
  ip_protocol                  = "tcp"
}

resource "aws_security_group" "worker" {
  name   = "switchyard-worker" # no ingress rules: nothing calls a worker
  vpc_id = aws_vpc.main.id
}

# Tasks may call out anywhere: ECR, SQS, CloudWatch, Secrets Manager.
resource "aws_vpc_security_group_egress_rule" "tasks_out" {
  for_each          = { api = aws_security_group.api.id, worker = aws_security_group.worker.id }
  security_group_id = each.value
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_security_group" "db" {
  name   = "switchyard-db"
  vpc_id = aws_vpc.main.id
}

# Only the API (and the migrate task, which uses the API's group) talks to
# the database. Workers don't need it.
resource "aws_vpc_security_group_ingress_rule" "db_from_api" {
  security_group_id            = aws_security_group.db.id
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

resource "aws_subnet" "tasks" {
  count             = 2
  vpc_id            = aws_vpc.main.id
  availability_zone = var.availability_zones[count.index]
  cidr_block        = cidrsubnet(aws_vpc.main.cidr_block, 8, 20 + count.index)
}
resource "aws_eip" "nat" {
  domain = "vpc"
}
resource "aws_nat_gateway" "egress" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  depends_on    = [aws_internet_gateway.main]
}
resource "aws_route_table" "tasks" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.egress.id
  }
}
resource "aws_route_table_association" "tasks" {
  count          = 2
  subnet_id      = aws_subnet.tasks[count.index].id
  route_table_id = aws_route_table.tasks.id
}
resource "aws_route_table" "database" {
  vpc_id = aws_vpc.main.id
  route  = []
}
resource "aws_route_table_association" "database" {
  count          = 2
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.database.id
}
resource "aws_vpc_security_group_ingress_rule" "rpc" {
  security_group_id            = aws_security_group.api.id
  referenced_security_group_id = aws_security_group.worker.id
  from_port                    = 9090
  to_port                      = 9090
  ip_protocol                  = "tcp"
}
resource "aws_vpc_security_group_egress_rule" "rpc" {
  security_group_id            = aws_security_group.worker.id
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = 9090
  to_port                      = 9090
  ip_protocol                  = "tcp"
}
resource "aws_vpc_security_group_egress_rule" "database" {
  security_group_id            = aws_security_group.api.id
  referenced_security_group_id = aws_security_group.db.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}
~~~

It's long, so take it in groups:

- **The VPC and the internet gateway.** `enable_dns_hostnames` is on because RDS endpoints are DNS names.
- **Three tiers of subnets**, two of each, one per availability zone. `count = 2` makes two copies of a resource, and `count.index` (0 or 1) picks the zone and the address range:
  - **public**, `10.20.0.0/24` and `10.20.1.0/24`, for the load balancer and the NAT;
  - **private**, `10.20.10.0/24` and `10.20.11.0/24`, for the database;
  - **tasks**, `10.20.20.0/24` and `10.20.21.0/24`, for the containers.

  `cidrsubnet(vpc, 8, n)` carves the n-th `/24` out of the `/16`.
- **Three route tables**, one per tier:
  - The public one sends `0.0.0.0/0` (everything not local) to the internet gateway.
  - The tasks one sends it to the NAT gateway.
  - The database one has `route = []`: no route out at all, only the VPC's own local traffic.
- **The NAT gateway** lives in a public subnet with an elastic (fixed) IP. There's one, to keep the lab cheap. If its zone fails, tasks can't pull images or reach AWS APIs until it's back.
- **The security groups and their rules.** Each rule is a separate resource, either `aws_vpc_security_group_ingress_rule` (traffic in) or `..._egress_rule` (traffic out):
  - ALB in: 443 from `var.client_cidr` only. ALB out: 8080 to the API group.
  - API in: 8080 from the ALB group, and 9090 from the worker group. API out: 5432 to the database group, and 443 anywhere, for AWS APIs.
  - Worker: no ingress at all, because nothing calls a worker. Out: 9090 to the API group, and 443 anywhere.
  - Database in: 5432 from the API group. Nothing else.

  Notice there's no rule from the worker to the database. The worker doesn't need it, so it can't.

### Step 2: The load balancer

Create `infra/loadbalancer.tf`:

<!-- file: infra/loadbalancer.tf -->
~~~hcl
resource "aws_lb" "main" {
  name                       = "switchyard"
  load_balancer_type         = "application"
  subnets                    = aws_subnet.public[*].id
  security_groups            = [aws_security_group.alb.id]
  drop_invalid_header_fields = true

  internal = false
}

resource "aws_lb_target_group" "api" {
  name        = "switchyard-api"
  port        = 8080
  protocol    = "HTTP"
  vpc_id      = aws_vpc.main.id
  target_type = "ip"
  health_check {
    path = "/health"
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  certificate_arn   = var.certificate_arn
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}
~~~

- `aws_lb` is an internet-facing (`internal = false`) application load balancer in both public subnets, behind the ALB security group. `drop_invalid_header_fields` makes it drop request headers with invalid names instead of passing them to the API, a common hardening step.
- `aws_lb_target_group` is where it sends traffic: port 8080, `target_type = "ip"` (Fargate tasks are addressed by IP), and a health check on `/health`, the endpoint the API has had since Core 01. A task that fails it gets no traffic.
- `aws_lb_listener` listens on 443 with your certificate and a TLS policy that allows only TLS 1.3 and 1.2, and forwards everything to the target group. There's no port 80 listener, so plain HTTP isn't served at all.

~~~bash
terraform -chdir=infra fmt -check -recursive && terraform -chdir=infra validate
~~~

<!-- run: terraform -chdir=infra fmt -check -recursive -->

`fmt -check` fails if any file isn't in Terraform's standard layout; `terraform fmt` fixes it.

### Step 3: What plan needs AWS for

Now that there are resources, try a real plan again, with no AWS credentials set. `$V` holds the fixture inputs from lesson 01; set it again if this is a new shell.

~~~bash
time terraform -chdir=infra plan -input=false $V
~~~

~~~text
Planning failed. Terraform encountered an error while generating this plan.

Error: No valid credential sources found

  with provider["registry.terraform.io/hashicorp/aws"],
  on versions.tf line 10, in provider "aws":
  10: provider "aws" {

Please see https://registry.terraform.io/providers/hashicorp/aws
for more information about providing credentials.

Error: failed to refresh cached credentials, no EC2 IMDS role found,
operation error ec2imds: GetMetadata, request canceled, context deadline
exceeded

real	0m9.305s
~~~

To plan resources, the provider must log in to AWS to ask what exists. It looked for credentials everywhere it knows, last of all the metadata service that an EC2 machine has (IMDS), which took most of those 9 seconds to time out. With no account, that's the end of `plan`. The peek test is how you read plans from here on.

### Step 4: Read the plan

List every resource the plan would create:

~~~bash
terraform -chdir=infra test -verbose | grep -E '^  # .* will be created|^Plan:'
~~~

~~~text
  # aws_eip.nat will be created
  # aws_internet_gateway.main will be created
  # aws_lb.main will be created
  # aws_lb_listener.https will be created
  # aws_lb_target_group.api will be created
  # aws_nat_gateway.egress will be created
  # aws_route_table.database will be created
  # aws_route_table.public will be created
  # aws_route_table.tasks will be created
  # aws_route_table_association.database[0] will be created
  # aws_route_table_association.database[1] will be created
  # aws_route_table_association.public[0] will be created
  # aws_route_table_association.public[1] will be created
  # aws_route_table_association.tasks[0] will be created
  # aws_route_table_association.tasks[1] will be created
  # aws_security_group.alb will be created
  # aws_security_group.api will be created
  # aws_security_group.db will be created
  # aws_security_group.worker will be created
  # aws_subnet.private[0] will be created
  # aws_subnet.private[1] will be created
  # aws_subnet.public[0] will be created
  # aws_subnet.public[1] will be created
  # aws_subnet.tasks[0] will be created
  # aws_subnet.tasks[1] will be created
  # aws_vpc.main will be created
  # aws_vpc_security_group_egress_rule.alb_to_api will be created
  # aws_vpc_security_group_egress_rule.database will be created
  # aws_vpc_security_group_egress_rule.rpc will be created
  # aws_vpc_security_group_egress_rule.tasks_out["api"] will be created
  # aws_vpc_security_group_egress_rule.tasks_out["worker"] will be created
  # aws_vpc_security_group_ingress_rule.alb_https will be created
  # aws_vpc_security_group_ingress_rule.api_from_alb will be created
  # aws_vpc_security_group_ingress_rule.db_from_api will be created
  # aws_vpc_security_group_ingress_rule.rpc will be created
Plan: 35 to add, 0 to change, 0 to destroy.
~~~

35 resources from two files. `count` shows as `[0]` and `[1]`; `for_each` (the `tasks_out` rule) shows its keys. Now read the two that face the internet, the listener and its firewall rule:

~~~bash
terraform -chdir=infra test -verbose | sed -n '/# aws_lb_listener.https will be created/,/^    }/p'
terraform -chdir=infra test -verbose | sed -n '/# aws_vpc_security_group_ingress_rule.alb_https will be created/,/^    }/p'
~~~

The parts that matter, from the two outputs (spacing tightened; Terraform lines them up much more widely):

~~~text
  # aws_lb_listener.https will be created
      + certificate_arn   = "arn:aws:acm:us-east-1:123456789012:certificate/fixture"
      + port              = 443
      + protocol          = "HTTPS"
      + ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  # aws_vpc_security_group_ingress_rule.alb_https will be created
      + cidr_ipv4         = "198.51.100.10/32"
      + from_port         = 443
      + to_port           = 443
~~~

HTTPS on 443, from one address only. Anything the plan shows as `(known after apply)`, such as IDs and ARNs, is assigned by AWS when the resource is created. Finally, check the subnet ranges with `terraform console`, which evaluates expressions:

~~~bash
echo 'cidrsubnet("10.20.0.0/16", 8, 10)' | terraform -chdir=infra console $V
echo 'cidrsubnet("10.20.0.0/16", 8, 21)' | terraform -chdir=infra console $V
~~~

~~~text
"10.20.10.0/24"
"10.20.21.0/24"
~~~

The first database subnet, and the second task subnet.

## Break it

Make a copy of `infra` and change the database rule, `db_from_api`, so it names an address range instead of the API's group:

~~~hcl
  cidr_ipv4                    = "0.0.0.0/0"
~~~

(replacing the `referenced_security_group_id` line). Validate and peek at that rule:

~~~text
$ terraform -chdir=infra validate
Success! The configuration is valid.

$ terraform -chdir=infra test -verbose | sed -n '/# aws_vpc_security_group_ingress_rule.db_from_api will be created/,/^    }/p'
  # aws_vpc_security_group_ingress_rule.db_from_api will be created
  + resource "aws_vpc_security_group_ingress_rule" "db_from_api" {
      + arn                    = (known after apply)
      + cidr_ipv4              = "0.0.0.0/0"
      + from_port              = 5432
      + id                     = (known after apply)
      + ip_protocol            = "tcp"
      + region                 = (known after apply)
      + security_group_id      = (known after apply)
      + security_group_rule_id = (known after apply)
      + tags_all               = (known after apply)
      + to_port                = 5432
    }
~~~

Valid, planned, and wrong: PostgreSQL open to the whole internet. (The database itself stays in subnets with no internet route, so it isn't reachable yet. But one routing mistake later, it would be, and the firewall is supposed to be the line that holds.) Terraform checks that your configuration is *well formed*, not that it's *safe*. Only a person reading the plan would notice, or a test written to look for it, which is what lesson 06 adds. Delete the copy.

## Check it

1. Trace a request from a browser to the database. Which security group rules allow each hop?
2. Why do the rules name security groups instead of the tasks' IP addresses?
3. The single NAT gateway's availability zone goes down. What still works, and what doesn't?
4. Why does `plan` need credentials, when the test framework doesn't?

<details>
<summary>Answers</summary>

1. Browser to ALB: `alb_https` (443 from the client range). ALB to API: `alb_to_api` out of the ALB, `api_from_alb` into the API (8080). API to database: `database` out of the API, `db_from_api` into the database (5432). Replies need no rules, because security groups are stateful.
2. Fargate tasks get new IPs every time they start. A rule naming the group follows whatever tasks are in it, without any change.
3. Requests in still work: the load balancer is in both zones and the tasks keep running. But tasks can't make outbound connections: new tasks can't pull their image, and calls to AWS APIs such as SQS fail, until the NAT's zone recovers. A second NAT in the other zone removes that, at extra cost.
4. A real plan compares the configuration with what exists in your account, so the provider has to ask AWS. The test's mock provider answers those questions itself, with made-up values, and never contacts AWS.

</details>

This proves the planned network has one public entry on 443 from one range, private tasks and database, and a firewall rule for every allowed hop and no other. It doesn't prove AWS accepts it, or that a request really flows end to end: that's the optional cloud exercise. Nothing yet *stops* an unsafe change, as the "Break it" showed.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `fmt -check` exits 3 with a file name | The file isn't in standard layout | `terraform -chdir=infra fmt` |
| `Reference to undeclared resource` | A rule names a group or subnet that isn't defined yet, or is misspelt | Check the name against the `resource` blocks |
| The plan shows `cidr_ipv4 = "0.0.0.0/0"` on a rule that should name a group | A rule was written with an address range | Use `referenced_security_group_id` |
| `test` hangs for a long time | Something in the test isn't mocked, so the real provider is trying to log in | Keep `mock_provider "aws"` at the top of the test file |

Read more: AWS documentation, [Security group rules](https://docs.aws.amazon.com/vpc/latest/userguide/security-group-rules.html), [NAT gateways](https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html), and Terraform documentation, [The `count` meta-argument](https://developer.hashicorp.com/terraform/language/meta-arguments/count).
