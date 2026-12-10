# 05 Exercise queue delivery and observe failures

> Shared unit: AWS and Terraform · Time: ~4 h · Builds on: 04

## The problem

Two things are still missing before anyone should run this stack.

The first is **knowing when it's broken**. In a cloud account nobody watches the dashboards at 3 a.m. Something has to notice that requests are failing, that messages are dead-lettering, or that the database is running out of disk, and tell a person.

The second is **knowing what it costs**. A cloud account bills by the hour whether you use it or not. A forgotten NAT gateway and database cost money every day until someone runs `terraform destroy`. A budget warning is the cheapest insurance there is.

And one piece of code: the **delivery task**, a small consumer that reads one message from SQS. It has the same rule as the Messaging unit's worker: never delete a message you haven't successfully handled. This lesson proves that rule with a test that doesn't need AWS.

## The mental model

~~~text
CloudWatch metrics ──▶ alarm (threshold, periods) ──▶ SNS topic ──▶ email
AWS billing        ──▶ budget (80% forecast, 100% actual) ──▶ email

SQS receive ──▶ handle ──ok──▶ delete      (gone)
                       └─err─▶ (no delete)  (visible again after 60 s; dead-lettered after 5)
~~~

## The pattern

**Alarm on symptoms users feel, with a person on the other end; budget before you build; delete a message only after its work succeeded.** Test the delete rule against a fake SQS endpoint, so you can count exactly which requests the code made.

## Build it

### Step 1: Alarms and a budget

Create `infra/alarms.tf`:

<!-- file: infra/alarms.tf -->
~~~hcl
# Alarms in CloudWatch, sent by email through an SNS topic.
resource "aws_sns_topic" "alarms" {
  name = "switchyard-alarms"
}

resource "aws_sns_topic_subscription" "email" {
  count     = var.alert_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email" # AWS emails a link; nothing arrives until you click it
  endpoint  = var.alert_email
}

# The fast burn: over 1.44% of requests failing (14.4 times the 0.1%
# budget) in each of two 5-minute periods.
resource "aws_cloudwatch_metric_alarm" "api_errors" {
  alarm_name          = "switchyard-api-error-budget-burn"
  alarm_description   = "Over 1.44% of API requests are failing. "
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0.0144
  evaluation_periods  = 2
  treat_missing_data  = "notBreaching" # no traffic is not an outage
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  metric_query {
    id = "errors"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_Target_5XX_Count"
      dimensions  = { LoadBalancer = aws_lb.main.arn_suffix }
      period      = 300
      stat        = "Sum"
    }
  }
  metric_query {
    id = "requests"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "RequestCount"
      dimensions  = { LoadBalancer = aws_lb.main.arn_suffix }
      period      = 300
      stat        = "Sum"
    }
  }
  metric_query {
    id          = "ratio"
    expression  = "errors / requests"
    label       = "Share of requests failing"
    return_data = true
  }
}

# Any dead-lettered message: something failed five times and needs a person.
resource "aws_cloudwatch_metric_alarm" "dead_letters" {
  for_each            = aws_sqs_queue.dead
  alarm_name          = "switchyard-dead-letters-${each.key}"
  alarm_description   = "Messages wait in ${each.value.name}. Read them, fix the cause, then redrive or discard them."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
}

# The database running out of CPU or disk.
resource "aws_cloudwatch_metric_alarm" "db_cpu" {
  alarm_name          = "switchyard-db-cpu"
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = 80
  alarm_actions       = [aws_sns_topic.alarms.arn]
}

resource "aws_cloudwatch_metric_alarm" "db_storage" {
  alarm_name          = "switchyard-db-storage"
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = 2 * 1024 * 1024 * 1024 # 2 GiB
  alarm_actions       = [aws_sns_topic.alarms.arn]
}

# A cloud account bills by the hour whether you are using it or not. This
# emails you before a forgotten "terraform destroy" becomes expensive.
resource "aws_budgets_budget" "monthly" {
  count        = var.alert_email == "" ? 0 : 1
  name         = "switchyard-monthly${local.recovery_suffix}"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }
}
~~~

The budget name uses lesson 04’s recovery suffix so both stacks can have a budget in the same account.

- An **SNS topic** is a broadcast channel; alarms publish to it, and subscribers receive the message. The email subscription only exists if `alert_email` is set. AWS emails a confirmation link first, and nothing is delivered until you click it.
- **`api_errors`** divides the load balancer's 5xx count by its request count, per 5-minute period, using **metric math** (`errors / requests`). It fires when more than 1.44% of requests fail in two periods in a row. That number is a **burn rate**: with an error budget of 0.1% failed requests, failing at 14.4 times that rate would use up a month's budget in about two days. `treat_missing_data = "notBreaching"` means no traffic isn't an outage.
- **`dead_letters`** fires when any message is visible in a dead-letter queue: something failed five times and needs a person. Its description says what to do.
- **`db_cpu`** and **`db_storage`** catch the database running hot (over 80% CPU for 10 minutes) or nearly full (under 2 GiB free).
- **The budget** exists only if there's an email to send to. It warns when spending is *forecast* to pass 80% of the monthly limit, and again when it has *actually* passed 100%. A budget only warns: it never stops anything. The bill keeps growing until the resources are gone.

### Step 2: The consumer module

The consumer is a separate Go module, in `queue/`. Create `queue/go.mod`:

<!-- file: queue/go.mod -->
~~~text
module switchyard/cloud

go 1.26.6

require (
	github.com/aws/aws-sdk-go-v2 v1.47.1
	github.com/aws/aws-sdk-go-v2/config v1.33.7
	github.com/aws/aws-sdk-go-v2/service/sqs v1.52.2
)

require (
	github.com/aws/aws-sdk-go-v2/credentials v1.20.7 // indirect
	github.com/aws/aws-sdk-go-v2/feature/ec2/imds v1.20.1 // indirect
	github.com/aws/aws-sdk-go-v2/internal/configsources v1.5.4 // indirect
	github.com/aws/aws-sdk-go-v2/internal/endpoints/v2 v2.8.4 // indirect
	github.com/aws/aws-sdk-go-v2/internal/v4a v1.5.4 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/accept-encoding v1.13.19 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/presigned-url v1.14.4 // indirect
	github.com/aws/aws-sdk-go-v2/service/signin v1.10.2 // indirect
	github.com/aws/aws-sdk-go-v2/service/sso v1.38.2 // indirect
	github.com/aws/aws-sdk-go-v2/service/ssooidc v1.43.2 // indirect
	github.com/aws/aws-sdk-go-v2/service/sts v1.51.2 // indirect
	github.com/aws/smithy-go v1.28.1 // indirect
)
~~~

It uses the AWS SDK for Go v2: its core, its config loader, and the SQS client. Create `queue/go.sum`:

<!-- file: queue/go.sum -->
~~~text
github.com/aws/aws-sdk-go-v2 v1.47.1 h1:uOIZnp4PK3ZhKI0dNrJrhTEsLxbpXHTAJlwoS1pvAtw=
github.com/aws/aws-sdk-go-v2 v1.47.1/go.mod h1:bttEH6JqnUL8LepvDVfdrds/fZ5bCIxzpe3abyUrhDU=
github.com/aws/aws-sdk-go-v2/config v1.33.7 h1:vgG8uuhm7vNsxr6BsXNG+Ciesh9iLdNPzarAAu/dB6A=
github.com/aws/aws-sdk-go-v2/config v1.33.7/go.mod h1:5KWNY38altxnd5cxcNoOTrFtJ7asFEiCiWfb2m+M2pE=
github.com/aws/aws-sdk-go-v2/credentials v1.20.7 h1:mit8rRVnmt+wvT4U6putiWSlwe3eKD2n6ElgyfcP/Mw=
github.com/aws/aws-sdk-go-v2/credentials v1.20.7/go.mod h1:/2pPi2qhPug21z6l3M0+AKUqAT1zn2MhRCtnQv8R5Zg=
github.com/aws/aws-sdk-go-v2/feature/ec2/imds v1.20.1 h1:8gALAAmacnIXh+z6VkdDanv4/IkG5APdg4DZLDTmLog=
github.com/aws/aws-sdk-go-v2/feature/ec2/imds v1.20.1/go.mod h1:Z7IJhJU+poOdJjUR2wpyY21ossQ1XS/R3Lk9Msq5kM4=
github.com/aws/aws-sdk-go-v2/internal/configsources v1.5.4 h1:CLq4+8UHCI+ZZYl/EuJxXovaIVN2xeeT8JV+dsApQ5E=
github.com/aws/aws-sdk-go-v2/internal/configsources v1.5.4/go.mod h1:Wv4q5sAM04xAMkoOedxLx2inVf6K5FdxYp+A61L+q/0=
github.com/aws/aws-sdk-go-v2/internal/endpoints/v2 v2.8.4 h1:dD4MR81I7YkpEBRk6UP9rocC2QnT3qVuXwzlYTtfGEs=
github.com/aws/aws-sdk-go-v2/internal/endpoints/v2 v2.8.4/go.mod h1:EcXV1kAFd5XwSkDHlj94gnF3q5CkJyYiIJfH8N0VmrE=
github.com/aws/aws-sdk-go-v2/internal/v4a v1.5.4 h1:7Wo47d/xn/7KttCSBd8EGYeZ7ULRFRkUHr6vkZPBzVQ=
github.com/aws/aws-sdk-go-v2/internal/v4a v1.5.4/go.mod h1:tDB2IVC1xC3vX8o+6uRlzhTxP3g1b77CZXFX/oD2FnQ=
github.com/aws/aws-sdk-go-v2/service/internal/accept-encoding v1.13.19 h1:bAdDl/HkGCcGPoe25ToSHEw23VIxt6CT5fLcg111BKg=
github.com/aws/aws-sdk-go-v2/service/internal/accept-encoding v1.13.19/go.mod h1:KaUzbLxv4CeSxh6ZCl9B4m7CuFenS8kUEaDs+f/DQr4=
github.com/aws/aws-sdk-go-v2/service/internal/presigned-url v1.14.4 h1:29SvnfGhXjTl8ONxFwbj2rs6lbhiFXD2CgFQmbT/bXY=
github.com/aws/aws-sdk-go-v2/service/internal/presigned-url v1.14.4/go.mod h1:wm04I5DMuNVvZHFe/dHnUxincvNbbK7AiNBbYsQivek=
github.com/aws/aws-sdk-go-v2/service/signin v1.10.2 h1:vrPP4O9VABnquYrDHfU+Fu0Fp6TuzaqPUu9Fh7VBBVY=
github.com/aws/aws-sdk-go-v2/service/signin v1.10.2/go.mod h1:xpo/geVldu8payT375WekctUzopG/hBU7miiqItMUlw=
github.com/aws/aws-sdk-go-v2/service/sqs v1.52.2 h1:6ZXe/lG2mbGhw10y/aiKbe/poytLoYJsdbKV1pT9+ws=
github.com/aws/aws-sdk-go-v2/service/sqs v1.52.2/go.mod h1:+TDqZ1h8CLkW9ewfQkSPWHYRjm7/wDThKeDlR46qyvE=
github.com/aws/aws-sdk-go-v2/service/sso v1.38.2 h1:I8F/K5ahKJ4npqeGBBmMPftQy3/o1A55VRq2eUcP9Ts=
github.com/aws/aws-sdk-go-v2/service/sso v1.38.2/go.mod h1:rRD/dnm7q0HYE/I5TMaPgkWyyUGLcwuxHLABsLnQ3e0=
github.com/aws/aws-sdk-go-v2/service/ssooidc v1.43.2 h1:i5nn7Ri5CgFfNRzwlUiZOIIUA+5Vgg+unNEC0PzF1+s=
github.com/aws/aws-sdk-go-v2/service/ssooidc v1.43.2/go.mod h1:skwM/xsbR/1ReUTesv9BhpJp1VjajR7DWQnuVLwiXsQ=
github.com/aws/aws-sdk-go-v2/service/sts v1.51.2 h1:AWSPqynwEJV8J2pl/p7aizCf7a23/NGHR+rK/KLOxi4=
github.com/aws/aws-sdk-go-v2/service/sts v1.51.2/go.mod h1:26zA0GhDrLo+yiLI2yXWxqB1PdsShfLikoI7GOEgugM=
github.com/aws/smithy-go v1.28.1 h1:R/nXH00c8qcfCzQVELtRw+eLQWtzv+VAIEFJ1/xxXlQ=
github.com/aws/smithy-go v1.28.1/go.mod h1:YE2RhdIuDbA5E5bTdciG9KrW3+TiEONeUWCqxX9i1Fc=
~~~

### Step 3: Receive, handle, then delete

Create `queue/internal/sqsprobe/delivery.go`:

<!-- file: queue/internal/sqsprobe/delivery.go -->
~~~go
// Package sqsprobe exercises receive and delete for an independent delivery queue.
package sqsprobe

import (
	"context"
	"errors"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/sqs"
)

func Once(ctx context.Context, client *sqs.Client, queue string, handle func(string) error) (bool, error) {
	out, err := client.ReceiveMessage(ctx, &sqs.ReceiveMessageInput{
		QueueUrl: &queue, MaxNumberOfMessages: 1, WaitTimeSeconds: 5,
	})
	if err != nil {
		return false, err
	}
	if len(out.Messages) == 0 {
		return false, nil
	}
	delivery := out.Messages[0]
	if delivery.ReceiptHandle == nil || delivery.Body == nil {
		return true, errors.New("missing SQS receipt or body")
	}
	if err := handle(aws.ToString(delivery.Body)); err != nil {
		return true, fmt.Errorf("handler left delivery unacknowledged: %w", err)
	}
	_, err = client.DeleteMessage(ctx, &sqs.DeleteMessageInput{QueueUrl: &queue, ReceiptHandle: delivery.ReceiptHandle})
	return true, err
}
~~~

- `Once` receives at most one message, waiting up to 5 seconds for one. No message is `false, nil`.
- A message without a receipt handle or body is an error. The **receipt handle** identifies *this delivery* of the message; it's what `DeleteMessage` needs, and each delivery gets a new one.
- It calls `handle` with the body. If that fails, `Once` returns the error **without deleting**. The message becomes visible again after the queue's 60-second visibility timeout (lesson 03), and SQS redelivers it.
- Only after `handle` succeeds does it delete, using the receipt of this delivery.

### Step 4: Test it against a fake SQS

The AWS SDK sends every call as an HTTP request. So the test gives the client a **fixture transport**, an `HTTPClient` that answers requests itself instead of sending them. Create `queue/internal/sqsprobe/delivery_test.go`:

<!-- file: queue/internal/sqsprobe/delivery_test.go -->
~~~go
package sqsprobe

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/sqs"
)

type fixtureTransport func(*http.Request) (*http.Response, error)

func (f fixtureTransport) Do(r *http.Request) (*http.Response, error) { return f(r) }

func TestFailedHandlerKeepsMessage(t *testing.T) {
	var mu sync.Mutex
	receives, deletes := 0, 0
	var issues []string
	fixture := fixtureTransport(func(r *http.Request) (*http.Response, error) {
		w := httptest.NewRecorder()
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/x-amz-json-1.0")
		switch r.Header.Get("X-Amz-Target") {
		case "AmazonSQS.ReceiveMessage":
			receives++
			fmt.Fprintf(w, `{"Messages":[{"MessageId":"job-notice","Body":"fixture","ReceiptHandle":"delivery-%d"}]}`, receives)
		case "AmazonSQS.DeleteMessage":
			deletes++
			var req struct{ ReceiptHandle string }
			if json.NewDecoder(r.Body).Decode(&req) != nil || req.ReceiptHandle != "delivery-2" {
				issues = append(issues, "expected the receipt from the successful retry")
			}
			fmt.Fprint(w, "{}")
		default:
			issues = append(issues, "unexpected SQS action")
			w.WriteHeader(http.StatusBadRequest)
		}
		return w.Result(), nil
	})
	endpoint := "http://fixture.invalid"
	client := sqs.New(sqs.Options{Region: "us-east-1", BaseEndpoint: &endpoint, Credentials: aws.AnonymousCredentials{}, HTTPClient: fixture})
	fail := errors.New("temporary failure")
	if got, err := Once(context.Background(), client, endpoint+"/queue", func(string) error { return fail }); !got || !errors.Is(err, fail) {
		t.Fatalf("first attempt: %t %v", got, err)
	}
	mu.Lock()
	deletedTooEarly := deletes != 0
	mu.Unlock()
	if deletedTooEarly {
		t.Fatal("failed handler deleted the message")
	}
	if _, err := Once(context.Background(), client, endpoint+"/queue", func(body string) error {
		if body != "fixture" {
			return errors.New("body changed")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if receives != 2 || deletes != 1 || len(issues) != 0 {
		t.Fatal(receives, deletes, issues)
	}
	t.Log("failed handler kept the message eligible for redelivery; success deleted the second receipt")
}
~~~

- `fixtureTransport` turns a function into something with a `Do` method, which is all the SDK needs from an HTTP client.
- The fixture reads the `X-Amz-Target` header, which names the SQS action. For `ReceiveMessage` it answers with one message, and a **new** receipt each time: `delivery-1`, then `delivery-2`, like real redeliveries. For `DeleteMessage` it records the call and checks the receipt is `delivery-2`.
- The test calls `Once` twice. The first handler fails: there must be **no** delete. The second succeeds: exactly one delete, of the second receipt. Two receives, one delete, no surprises.
- `aws.AnonymousCredentials{}` and the endpoint `http://fixture.invalid` mean nothing is signed for, or sent to, AWS.

### Step 5: The command

Create `queue/cmd/cloud-delivery/main.go`:

<!-- file: queue/cmd/cloud-delivery/main.go -->
~~~go
package main

import (
	"context"
	"errors"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/sqs"
	"switchyard/cloud/internal/sqsprobe"
)

func run(ctx context.Context) error {
	queue := os.Getenv("DELIVERY_QUEUE_URL")
	if queue == "" {
		return errors.New("DELIVERY_QUEUE_URL is required")
	}
	cfg, err := config.LoadDefaultConfig(ctx)
	if err != nil {
		return err
	}
	poll, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	received, err := sqsprobe.Once(poll, sqs.NewFromConfig(cfg), queue, func(body string) error {
		if body != "switchyard-delivery-check" {
			return errors.New("unsupported lab notice")
		}
		log.Print("processed synthetic delivery notice")
		return nil
	})
	if err != nil {
		return err
	}
	if !received {
		log.Print("no message before the long poll expired")
	}
	return nil
}
func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}
~~~

It reads the queue URL from the environment, loads AWS credentials the standard way (inside ECS, from the task role), and handles one message. It only accepts the lab's synthetic notice, `switchyard-delivery-check`, so a stray message can't be mistaken for real work. `signal.NotifyContext` stops it cleanly on `SIGTERM`, which is how ECS stops tasks.

~~~bash
(cd queue && go vet ./... && go test -race -count=1 -v ./...)
~~~

<!-- run: (cd queue && go vet ./... && go test -race -count=1 -v ./...) -->

~~~text
?   	switchyard/cloud/cmd/cloud-delivery	[no test files]
=== RUN   TestFailedHandlerKeepsMessage
    delivery_test.go:72: failed handler kept the message eligible for redelivery; success deleted the second receipt
--- PASS: TestFailedHandlerKeepsMessage (0.00s)
PASS
ok  	switchyard/cloud/internal/sqsprobe	1.028s
~~~

### Step 6: Read the alarms and the budget

~~~bash
terraform -chdir=infra test -verbose | grep -E '^Plan:|# aws_budgets|# aws_sns_topic_subscription'
terraform -chdir=infra test -verbose -var alert_email=ops@example.invalid | grep -E '^Plan:|# aws_budgets|# aws_sns_topic_subscription'
~~~

~~~text
Plan: 69 to add, 0 to change, 0 to destroy.
  # aws_budgets_budget.monthly[0] will be created
  # aws_sns_topic_subscription.email[0] will be created
Plan: 71 to add, 0 to change, 0 to destroy.
~~~

Without an email there's no budget and no subscription: 69 resources. With one, both appear: 71. Then the error-rate alarm:

~~~bash
terraform -chdir=infra test -verbose | sed -n '/# aws_cloudwatch_metric_alarm.api_errors will be created/,/^    }/p' \
  | grep -E 'threshold|evaluation_periods|expression|metric_name|period|treat_missing'
~~~

~~~text
      + evaluation_periods                    = 2
      + threshold                             = 0.0144
      + treat_missing_data                    = "notBreaching"
          + expression  = "errors / requests"
              + metric_name = "HTTPCode_Target_5XX_Count"
              + period      = 300
              + metric_name = "RequestCount"
              + period      = 300
~~~

## Break it

In a copy of `queue/`, move the `DeleteMessage` call to **before** `handle`: delete first, then process. Run the test:

~~~text
?   	switchyard/cloud/cmd/cloud-delivery	[no test files]
--- FAIL: TestFailedHandlerKeepsMessage (0.00s)
    delivery_test.go:57: failed handler deleted the message
FAIL
FAIL	switchyard/cloud/internal/sqsprobe	0.008s
FAIL
~~~

The first handler failed, but the message was already gone, so SQS would never deliver it again. That's the "acknowledge first" mistake from the Messaging unit, on a different queue: a lost message, and no error anywhere except in this test.

## Check it

1. The handler fails three times, then succeeds. How many receipts did the message have, and which one was deleted?
2. Why does the budget alert not stop the spending?
3. Why does the error alarm use a ratio rather than a count of 5xx responses?
4. What does the fixture test prove, and what does it not prove about real SQS?

<details>
<summary>Answers</summary>

1. Four receipts, one per delivery; only the fourth, from the successful attempt, was deleted. Each failure left the message to reappear after the visibility timeout.
2. A budget is a notification, not a limit: AWS keeps running, and billing, whatever you've created. Only removing the resources stops it, which is why the cloud exercise ends with `terraform destroy` and a check that everything is gone.
3. A count depends on traffic: 50 errors is terrible out of 100 requests and fine out of a million. The ratio is the share of users affected, which is what the error budget is about.
4. It proves `Once` makes the right calls in the right order: receive, then delete only after success, with the right receipt. It doesn't prove anything SQS itself does: the visibility timeout, redelivery, the receive count, or moving a message to the dead-letter queue.

</details>

This proves the consumer never deletes a message it failed to handle, and that the planned alarms and budget are what was intended. It doesn't prove the alarms fire or the emails arrive: that needs a real account.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `failed handler deleted the message` | `DeleteMessage` runs before or regardless of `handle` | Return on a handler error, before deleting |
| `expected the receipt from the successful retry` | The delete used an old receipt | Delete with the receipt from this receive |
| `go: ... checksum mismatch` | `go.sum` was mistyped | Copy it again exactly |
| No budget in the plan | `alert_email` is empty | Budgets and the email subscription need an address |

Read more: AWS documentation, [Using CloudWatch alarms](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/AlarmThatSendsEmail.html), [AWS Budgets](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html), and the Google SRE workbook, [Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/).
