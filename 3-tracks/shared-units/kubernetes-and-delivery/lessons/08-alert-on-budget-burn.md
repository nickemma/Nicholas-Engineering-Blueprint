# 08 Alert on budget burn

> Shared unit: Kubernetes and delivery · Time: ~6 h · Builds on: 07

## The problem

Lesson 05 judged the canary by eye: you sent a few requests, read the status codes and the counters, and decided. That works for one release with you watching. It doesn't work at 3 a.m., or for the tenth release of the day, or when the failure is 3% of requests rather than all of them.

So the judgement needs to be written down as a rule a machine evaluates continuously. Writing it is harder than it looks:

- **"Any failure"** fires constantly: real systems always fail a little, from a client hanging up or a timeout somewhere.
- **"Average error rate over the last hour above 1%"** is calm, and much too slow: a canary failing every request takes many minutes to move an hour's average.
- **A short window** is fast but nervous: one bad second, a blip, and someone is paged.

Core 08 defined a **service level objective** (SLO): a target such as "99% of requests succeed". That 1% of allowed failure is the **error budget**. The useful question isn't "are there errors?", but "are we spending the budget much faster than we can afford?": the **burn rate**. And checking it over two windows at once, a short one and a longer one, gives an alert that's both quick and calm.

## The mental model

~~~text
frontend-entry /metrics ──scrape every 2 s──▶ Prometheus
  delivery_attempts_total{track, result}        │
                                                ├─ bad share, last 20 s, per track  > 10% ?  ┐
                                                ├─ bad share, last 45 s, per track  > 10% ?  ├ both, for 4 s → FIRE
                                                │                                            ┘ (one alert per track)
                                                └──▶ Grafana dashboard: bad share per track over time
~~~

- The objective is 99%, so the budget allows 1% bad. A bad share above **10%** is spending the budget at **more than ten times** the sustainable rate.
- The **20-second** window makes the alert fire soon after a real failure starts. The **45-second** window stops a short blip from firing it: a few bad seconds can push the short window over, but not the long one. Requiring the condition to hold **for 4 s** adds a little more patience.
- Grouping **by track** gives stable and canary separate alerts. A failing canary must not page as "the service is down", and a healthy canary mustn't hide a failing stable.

These windows are tiny so the lab finishes in minutes. In production, with a 30-day budget, the same shape uses windows like 5 minutes and 1 hour.

## The pattern

**Alert on the rate at which the error budget is being spent, over a short and a long window together, separately for each release track, and test the rule with synthetic data before trusting it with real traffic.**

## Build it

### Step 1: Scrape the entry

Create `chart/files/observability/prometheus.yaml`:

<!-- file: chart/files/observability/prometheus.yaml -->
~~~yaml
global:
  scrape_interval: 2s
  evaluation_interval: 2s
rule_files: [/etc/lab/burn.yaml]
scrape_configs:
  - job_name: delivery
    static_configs:
      - targets: [frontend-entry:8080]
~~~

- Prometheus **scrapes** (fetches `/metrics` from) its targets every 2 s, and evaluates its rules every 2 s. Both are far more often than you'd use in production, to keep the lab quick.
- The rules come from `/etc/lab/burn.yaml`, the next file, mounted from the same ConfigMap.
- The one target is `frontend-entry:8080`, the Service name. The entry counts every client request, by track: exactly the client-side view lesson 05 argued for.

### Step 2: The burn-rate rule

Create `chart/files/observability/burn.yaml`:

<!-- file: chart/files/observability/burn.yaml -->
~~~yaml
groups:
- name: delivery
  interval: 2s
  rules:
  - alert: DeliveryBudgetBurn
    expr: |
      (
        sum by (track) (rate(delivery_attempts_total{result="bad"}[20s]))
        / clamp_min(sum by (track) (rate(delivery_attempts_total[20s])), 1e-9)
      ) > 0.10
      and
      (
        sum by (track) (rate(delivery_attempts_total{result="bad"}[45s]))
        / clamp_min(sum by (track) (rate(delivery_attempts_total[45s])), 1e-9)
      ) > 0.10
    for: 4s
    labels: {severity: lab}
    annotations:
      summary: "Request budget burning on {{ $labels.track }}"
~~~

Read the expression from the inside out:

- `rate(delivery_attempts_total{result="bad"}[20s])`: bad requests per second over the last 20 s, for each series.
- `sum by (track) (…)`: added up per track.
- Divided by the rate of **all** attempts for that track. `clamp_min(…, 1e-9)` keeps the divisor above zero, so a track with no traffic gives `0` rather than an error.
- `> 0.10`: more than 10% bad.
- `and` the same over **45 s**. `and` keeps only tracks present on both sides, so both windows must agree.
- `for: 4s`: the result must stay true for 4 s before the alert fires; until then it's **pending**.
- The label `severity: lab` and a summary naming the track travel with the alert.

### Step 3: A dashboard

Create `chart/files/observability/grafana.yaml`:

<!-- file: chart/files/observability/grafana.yaml -->
~~~yaml
apiVersion: 1
datasources:
- name: Lab Prometheus
  uid: lab
  type: prometheus
  access: proxy
  url: http://prometheus:9090
  isDefault: true
~~~

A Grafana **data source**: the `prometheus` Service, given the fixed ID `lab` so the dashboard can refer to it.

Create `chart/files/observability/provider.yaml`:

<!-- file: chart/files/observability/provider.yaml -->
~~~yaml
apiVersion: 1
providers:
- name: switchyard
  type: file
  options:
    path: /etc/lab
~~~

A dashboard **provider**: load every dashboard file found in `/etc/lab`.

Create `chart/files/observability/dashboard.json`:

<!-- file: chart/files/observability/dashboard.json -->
~~~json
{
  "title": "Switchyard delivery",
  "uid": "switchyard-delivery",
  "schemaVersion": 39,
  "panels": [
    {
      "id": 1, "title": "Failed request share by track", "type": "timeseries",
      "datasource": {"uid": "lab"},
      "gridPos": {"h": 8, "w": 24, "x": 0, "y": 0},
      "targets": [{
        "refId": "A",
        "expr": "sum by (track) (rate(delivery_attempts_total{result=\"bad\"}[20s])) / clamp_min(sum by (track) (rate(delivery_attempts_total[20s])), 1e-9)"
      }]
    }
  ]
}
~~~

One time-series panel, the 20-second bad share per track, from the `lab` data source. Grafana provisions it at start-up; nobody clicks anything together by hand, so the dashboard is reviewed and versioned like any other code.

### Step 4: Test the rule before it meets traffic

`promtool`, Prometheus's own tool, can run a rule against made-up series and check which alerts fire at which moments. Create `ops/burn-test.yaml`:

<!-- file: ops/burn-test.yaml -->
~~~yaml
rule_files: [../chart/files/observability/burn.yaml]
evaluation_interval: 2s
tests:
- interval: 2s
  input_series:
  - series: 'delivery_attempts_total{track="stable",result="good"}'
    values: '0+1x45'
  - series: 'delivery_attempts_total{track="stable",result="bad"}'
    values: '0+0x45'
  - series: 'delivery_attempts_total{track="canary",result="bad"}'
    values: '0+0x8 0+1x9 9+0x28'
  - series: 'delivery_attempts_total{track="canary",result="good"}'
    values: '0+1x8 8+0x9 8+1x28'
  alert_rule_test:
  - eval_time: 12s
    alertname: DeliveryBudgetBurn
    exp_alerts: []
  - eval_time: 30s
    alertname: DeliveryBudgetBurn
    exp_alerts:
    - exp_labels: {track: canary, severity: lab}
      exp_annotations: {summary: "Request budget burning on canary"}
  - eval_time: 85s
    alertname: DeliveryBudgetBurn
    exp_alerts: []
~~~

The series are counters written in promtool's shorthand: `0+1x45` means "start at 0, add 1 every step, 45 times", one step being 2 s. So:

- **Stable**: one good request per step, never a bad one.
- **Canary**: good for 8 steps (16 s); then **bad** for 9 steps (18 s); then good again.

And the expected alerts:

- at **12 s**: none (everything has been good);
- at **30 s**: the canary alert, with its labels and summary, and **no** stable alert;
- at **85 s**: none: the canary recovered and both windows have moved past the bad stretch.

Create `ops/check-alerts.sh`:

<!-- file: ops/check-alerts.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
if command -v promtool >/dev/null; then
  promtool test rules ops/burn-test.yaml
else
  docker run --rm --network none --user "$(id -u):$(id -g)" --entrypoint /bin/promtool \
    -v "$PWD/ops/burn-test.yaml:/lab/ops/burn-test.yaml:ro" \
    -v "$PWD/chart/files/observability/burn.yaml:/lab/chart/files/observability/burn.yaml:ro" \
    -w /lab prom/prometheus:v3.15.0 test rules ops/burn-test.yaml
fi
~~~

It runs `promtool test rules` directly if you have it, and otherwise from the Prometheus image, with no network, as your own user, with the two files mounted read-only.

~~~bash
helm lint chart --set observability.enabled=true
bash ops/check-alerts.sh
~~~

<!-- run: helm lint chart --set observability.enabled=true && if command -v promtool >/dev/null || [[ "${SWITCHYARD_DELIVERY_PROMTOOL:-0}" == 1 ]]; then bash ops/check-alerts.sh; fi -->

~~~text
$ bash ops/check-alerts.sh
  SUCCESS
~~~

The rule passed all three checkpoints against data with a known answer.

### Step 5: Bring up Prometheus and Grafana

The ConfigMap now has their files. Upgrade, then restart the two Deployments: changing a ConfigMap doesn't restart the Pods that use it, and these two have been waiting since lesson 07 for files that didn't exist:

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values
kubectl -n delivery-steps rollout restart deployment/prometheus deployment/grafana
kubectl -n delivery-steps rollout status deployment/prometheus --timeout=120s
kubectl -n delivery-steps rollout status deployment/grafana --timeout=180s
kubectl -n delivery-steps get pods -l "app in (collector,prometheus,grafana)"
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps --reuse-values | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 14
$ kubectl -n delivery-steps rollout restart deployment/prometheus deployment/grafana
deployment.apps/prometheus restarted
deployment.apps/grafana restarted
$ kubectl -n delivery-steps rollout status deployment/prometheus --timeout=120s | tail -1; kubectl -n delivery-steps rollout status deployment/grafana --timeout=180s | tail -1
deployment "prometheus" successfully rolled out
deployment "grafana" successfully rolled out
$ kubectl -n delivery-steps get pods -l "app in (collector,prometheus,grafana)"
NAME                         READY   STATUS    RESTARTS      AGE
collector-76f4978bb9-l6g6r   1/1     Running   0             63s
grafana-779d59cbb6-8glpt     0/1     Error     2 (25s ago)   63s
grafana-d8c6db858-rmjsl      1/1     Running   0             34s
prometheus-6c5cbffb5-jhngz   1/1     Running   0             34s
~~~

Prometheus and Grafana are `Running` and ready. The Grafana Pod in `Error` is lesson 07's, still being replaced: it never got its files, and the new Pod has taken over.

Then forward the entry, Prometheus and Grafana, and ask each what it sees:

~~~bash
kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
kubectl -n delivery-steps port-forward svc/prometheus 19090:9090 >/dev/null &
kubectl -n delivery-steps port-forward svc/grafana 13000:3000 >/dev/null &
curl -s localhost:19090/api/v1/targets | python3 -c "import json, sys; [print(t['scrapeUrl'], t['health']) for t in json.load(sys.stdin)['data']['activeTargets']]"
curl -s localhost:19090/api/v1/rules | python3 -c "import json, sys; [print(r['name'], r['state'], r['duration']) for g in json.load(sys.stdin)['data']['groups'] for r in g['rules']]"
alerts() { curl -s localhost:19090/api/v1/alerts | python3 -c "import json, sys; a = json.load(sys.stdin)['data']['alerts']; print([(x['labels']['track'], x['state']) for x in a] or 'no alerts')"; }
alerts
curl -s localhost:13000/api/dashboards/uid/switchyard-delivery | python3 -c "import json, sys; d = json.load(sys.stdin)['dashboard']; print(d['title'], '/', d['panels'][0]['title'])"
~~~

~~~text
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
$ kubectl -n delivery-steps port-forward svc/prometheus 19090:9090 >/dev/null &
$ kubectl -n delivery-steps port-forward svc/grafana 13000:3000 >/dev/null &
$ curl -s localhost:19090/api/v1/targets | python3 -c "import json, sys; [print(t[\"scrapeUrl\"], t[\"health\"]) for t in json.load(sys.stdin)[\"data\"][\"activeTargets\"]]"
http://frontend-entry:8080/metrics up
$ curl -s localhost:19090/api/v1/rules | python3 -c "import json, sys; [print(r[\"name\"], r[\"state\"], r[\"duration\"]) for g in json.load(sys.stdin)[\"data\"][\"groups\"] for r in g[\"rules\"]]"
DeliveryBudgetBurn inactive 4
$ curl -s localhost:19090/api/v1/alerts | python3 -c "import json, sys; a = json.load(sys.stdin)[\"data\"][\"alerts\"]; print([(x[\"labels\"][\"track\"], x[\"state\"]) for x in a] or \"no alerts\")"
no alerts
$ curl -s localhost:13000/api/dashboards/uid/switchyard-delivery | python3 -c "import json, sys; d = json.load(sys.stdin)[\"dashboard\"]; print(d[\"title\"], \"/\", d[\"panels\"][0][\"title\"])"
Switchyard delivery / Failed request share by track
~~~

The entry is being scraped (`up`), the rule is loaded and `inactive`, with its 4-second hold, nothing is firing, and Grafana provisioned the dashboard. Open <http://localhost:13000/d/switchyard-delivery> in a browser to see the panel; it's empty until there's traffic.

### Step 6: Fire it

Ship lesson 05's broken candidate again, and send both routes a steady stream of requests, checking the alerts every 10 seconds:

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values --set canaryFault=true
for t in $(seq 0 10 80); do
  printf '%3ss ' $t; alerts
  for i in $(seq 20); do curl -s -o /dev/null localhost:18080/health; curl -s -o /dev/null localhost:18080/candidate/health; sleep 0.5; done
done
curl -s localhost:18080/metrics | grep canary
curl -s "localhost:19090/api/v1/query" --data-urlencode \
  "query=sum by (track) (rate(delivery_attempts_total{result=\"bad\"}[20s])) / clamp_min(sum by (track) (rate(delivery_attempts_total[20s])), 1e-9)" \
  | python3 -c "import json, sys; [print(x['metric']['track'], round(float(x['value'][1]), 3)) for x in json.load(sys.stdin)['data']['result']]"
~~~

The last command asks Prometheus for the alert's short-window ratio, the first half of `burn.yaml`'s expression, per track.

~~~text
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set canaryFault=true | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 15
$ for t in $(seq 0 10 80); do printf "%3ss " $t; alerts; (20 rounds of both routes, 0.5 s apart); done
  0s no alerts
 10s [('canary', 'firing')]
 20s [('canary', 'firing')]
 30s [('canary', 'firing')]
 40s [('canary', 'firing')]
 50s [('canary', 'firing')]
 60s [('canary', 'firing')]
 70s [('canary', 'firing')]
 80s [('canary', 'firing')]
$ curl -s localhost:18080/metrics | grep canary
delivery_attempts_total{track="canary",result="good"} 0
delivery_attempts_total{track="canary",result="bad"} 180
$ curl -s "localhost:19090/api/v1/query" --data-urlencode "query=sum by (track) (rate(delivery_attempts_total{result=\"bad\"}[20s])) / clamp_min(sum by (track) (rate(delivery_attempts_total[20s])), 1e-9)" | python3 -c "import json, sys; [print(x[\"metric\"][\"track\"], round(float(x[\"value\"][1]), 3)) for x in json.load(sys.stdin)[\"data\"][\"result\"]]"
stable 0.0
canary 1.0
~~~

- At 0 s nothing is firing: the broken canary has only just replaced the healthy one.
- By the 10-second check the canary alert is **firing**. Every `/candidate/` request failed: the canary Pod never turns ready, so its Service has no endpoints and the entry's proxy gets nothing back. Both windows passed 10% within a few scrapes, and the condition then held for the 4-second `for:`.
- The counters agree: 180 canary attempts (9 rounds × 20), every one bad. The ratio query shows `canary 1.0` (100% bad) and `stable 0.0`.
- **Stable never alerts**, though it took the same traffic. The rule groups by `track`, so one track's failure is never averaged away by the other's success. That's the point of a canary: the alert names the release, not the whole service.

### Step 7: Recover

Turn the fault off and keep the same traffic going:

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values --set canaryFault=false
kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=60s
for t in $(seq 0 10 90); do
  printf '%3ss ' $t; alerts
  for i in $(seq 20); do curl -s -o /dev/null localhost:18080/health; curl -s -o /dev/null localhost:18080/candidate/health; sleep 0.5; done
done
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set canaryFault=false | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 16
$ kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=60s | tail -1
deployment "frontend-canary" successfully rolled out
$ for t in $(seq 0 10 90); do printf "%3ss " $t; alerts; (20 rounds of both routes, 0.5 s apart); done
  0s [('canary', 'firing')]
 10s [('canary', 'firing')]
 20s no alerts
 30s no alerts
 40s no alerts
 50s no alerts
 60s no alerts
 70s no alerts
 80s no alerts
 90s no alerts
~~~

- The canary is ready again within seconds of the upgrade, but the alert keeps **firing** at 0 s and 10 s. The 45-second window still remembers the failures; the 20-second one is clearing.
- By 20 s the short window has fallen under 10%, the `and` is false, and the alert is gone. No hold time applies on the way out: Prometheus resolves an alert as soon as its expression stops matching.
- It then stays quiet for the next 70 seconds of healthy traffic.

So the two windows split the work. Both must agree before the alert fires, which filters out blips (see "Break it"). The short window lets it clear quickly once the canary is fixed.

Stop the port-forwards with `kill %1 %2 %3`.

## Break it

Write the "obvious" rule, one 20-second window and no hold time, and test both rules against a **blip**: a canary that's healthy except for two bad requests in a row, four seconds of trouble.

~~~bash
mkdir -p .lab/blip && cp chart/files/observability/burn.yaml .lab/blip/
cat > .lab/blip/naive.yaml <<'EOF'
groups:
- name: delivery
  interval: 2s
  rules:
  - alert: DeliveryBudgetBurn
    expr: |
      sum by (track) (rate(delivery_attempts_total{result="bad"}[20s]))
      / clamp_min(sum by (track) (rate(delivery_attempts_total[20s])), 1e-9) > 0.10
    labels: {severity: lab}
EOF
for rule in burn naive; do cat > .lab/blip/blip-$rule.yaml <<EOF
rule_files: [$rule.yaml]
evaluation_interval: 2s
tests:
- interval: 2s
  input_series:
  - series: 'delivery_attempts_total{track="canary",result="good"}'
    values: '0+1x45'
  - series: 'delivery_attempts_total{track="canary",result="bad"}'
    values: '0+0x10 1 2 2+0x33'
  alert_rule_test:
  - eval_time: 26s
    alertname: DeliveryBudgetBurn
    exp_alerts: []
EOF
done
for rule in burn naive; do echo "== $rule"; docker run --rm --network none --user "$(id -u):$(id -g)" \
  --entrypoint /bin/promtool -v "$PWD/.lab/blip:/lab:ro" -w /lab prom/prometheus:v3.15.0 test rules blip-$rule.yaml; done
~~~

~~~text
== burn
  SUCCESS

== naive

  FAILED:
    alertname: DeliveryBudgetBurn, time: 26s,
        exp:[],
        got:[
            0:
              Labels:{alertname="DeliveryBudgetBurn", severity="lab", track="canary"}
              Annotations:{}
            ]
~~~

Both tests expect **no** alert during a four-second blip. The lesson's rule passes. The naive rule fires: two bad requests out of about twelve in its only window is over 10%, and with no long window and no hold time, nothing holds it back. Run that rule in production and every small hiccup pages someone; within a week, people start ignoring the alert, and then it misses the real failure.

## Check it

1. With a 99% objective, what does "bad share above 10%" mean in terms of the error budget?
2. What does each of the two windows contribute, and what does `for: 4s` add?
3. Why is the rule grouped by track?
4. Why test the rule with promtool rather than waiting for a real failure?
5. Why did Prometheus and Grafana need a restart after the upgrade?
6. During the failure, the stable track had no alert. Which client results made that true?

<details>
<summary>Answers</summary>

1. The budget allows 1% bad. 10% bad is spending it more than ten times faster than the rate that would just use it up by the end of the period.
2. The short window makes the alert fire soon after a real failure starts. The long window makes it ignore a short blip. The hold time requires the condition to persist across several evaluations before firing.
3. So a failing canary raises a canary alert while stable stays quiet, and the reverse. Mixed together, a broken canary's test traffic could look like a small error rate on "the service".
4. A rule's correctness depends on timing and arithmetic that's hard to reason about. promtool checks it in seconds against data where the right answer is known, including the cases where it must *not* fire. Waiting for a real failure would mean finding the rule's bugs during an incident.
5. Kubernetes doesn't restart Pods when a ConfigMap they mount changes. These two were already stuck without their files, so a restart was the way to make them start with the new ones.
6. Every `/health` request through stable returned `200`, so stable's bad share stayed at 0 in both windows.

</details>

This proves a failing canary raises its own alert within the lab window, stable stays quiet, and recovery clears it, with a rule tested against both a real failure and a blip. It doesn't prove anything about the **boundaries** around the workloads: who may connect to what, and what a Pod may do. That's lesson 10.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `check-alerts.sh` fails at `docker run` | Docker unavailable and no `promtool` | Install `promtool`, or start Docker |
| Prometheus `CrashLoopBackOff` after the upgrade | Still running with lesson 07's ConfigMap | `kubectl -n delivery-steps rollout restart deployment/prometheus` |
| Target health `down` | The entry isn't reachable, or the Service name differs | `kubectl -n delivery-steps get svc frontend-entry` |
| The alert never fires | Not enough canary traffic, or the fault isn't on | Keep the request loop going; check `helm get values` for `canaryFault: true` |
| The alert never clears | Traffic stopped: with no new requests, the bad share in the window doesn't fall | Keep sending requests until both windows have moved past the failure |
| Grafana returns `{"message":"Dashboard not found"}` | Grafana started before its provisioning files existed | Restart it, as in step 5 |

Read more: Google's SRE workbook, [Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/), especially "Multiwindow, Multi-Burn-Rate Alerts"; Prometheus documentation, [Unit testing for rules](https://prometheus.io/docs/prometheus/latest/configuration/unit_testing_rules/).
