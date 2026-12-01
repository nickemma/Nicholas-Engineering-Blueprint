# 00 Before you start

> Shared unit: AWS and Terraform · Time: ~1 h · Builds on: [Core 03](../../../../2-core/03-docker-and-postgres/README.md) and [Core 08](../../../../2-core/08-shipping-safely/README.md)

## What this unit is about

So far Switchyard has run on your laptop: processes, containers, a database in Docker. Real services run on someone else's machines, and the most common someone is **AWS**, Amazon's cloud. In this unit you describe a complete Switchyard deployment on AWS:

- a private network;
- a load balancer as the only public door;
- the API and worker as containers on **ECS Fargate**, AWS's service for running containers without managing servers;
- PostgreSQL on **RDS**, AWS's managed database;
- an **SQS** queue with a dead-letter queue;
- an **S3** bucket;
- narrowly scoped permissions, alarms, and a budget warning.

You won't click any of it together in a web console. You'll write it in **Terraform**, a language for describing infrastructure as code. Terraform compares what you wrote with what exists, and shows you a **plan**: exactly what it would create, change or destroy. Reading that plan before anything happens is the skill this unit teaches. A plan is how you catch a database exposed to the internet, or a permission much wider than it should be, before it exists.

**You don't need an AWS account.** Every lesson works offline. Terraform's test framework can replace AWS with a **mock**: it still checks your configuration against AWS's real schema, and still prints a real plan, but nothing is sent to AWS and nothing costs money. Creating the stack for real is an [optional exercise](../cloud-exercise.md) for learners with a sandbox account, after the unit.

## What you need

- **Terraform 1.10 or later.** Install it from [HashiCorp's instructions](https://developer.hashicorp.com/terraform/install).
- **Go 1.26.6 or later**, from the core, for lesson 05's queue code.
- **Bash and Python 3**, for the gate.
- **About 1 GB of disk**: the AWS provider that Terraform downloads in lesson 01 is about 820 MB.

Check them:

~~~bash
terraform version && go version && python3 --version
~~~

~~~text
Terraform v1.15.8
on linux_amd64
go version go1.26.6 linux/amd64
Python 3.14.7
~~~

Your versions may be newer.

## Set up a working directory

From your Blueprint checkout, save the repository path (the gate lives there) and make a fresh directory:

~~~bash
export blueprint="$PWD"
mkdir -p ~/blueprint/aws && cd ~/blueprint/aws
~~~

The Terraform goes in `infra/`, two Dockerfiles and a build script in `ops/`, and a small Go module in `queue/`.

## The map

| Lesson | You build | You read in the plan |
|---|---|---|
| 01 | Versions, variables, a plan you can read offline | Validation refusing a bad input; what `plan` needs AWS for |
| 02 | The network and the load balancer | 35 resources; which ones are public; a database opened to the world |
| 03 | Permissions, the queues, the bucket | The exact policy the delivery task gets |
| 04 | The database and the containers | Service counts at 0, then 1; where the password does and doesn't appear |
| 05 | Alarms, a budget, and the queue consumer | A test that a failed message isn't deleted |
| 06 | The policy tests | Every check at once, and a broken copy that must fail |
