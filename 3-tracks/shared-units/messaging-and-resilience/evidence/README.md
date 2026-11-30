# Messaging and resilience · Evidence

The reference runs used Go 1.26.6 with the `rabbitmq:4-management` and `postgres:17` Docker images.

- [Lesson walkthrough](lessons.txt). The session behind lessons 02 to 04: a command waiting with no worker, a worker crashing after its commit, the replacement receiving the redelivery, a producer's repeat leaving one effect but a second event, v1 and v2 sharing one effect, v99 and an ID conflict dead-lettered, and a stuck dependency retried until the broker dead-lettered it.
- [Routing](routing.txt). A confirmed publish to a real queue and an unroutable one (reply code 312), with the declared queues and their arguments.
- [Gate capture](gate.txt). Contract and circuit breaker tests, the four live scenarios, and the premature-acknowledgment negative control failing as required.
- [Clean lesson replay](replay.txt). All lesson markers replayed from a new scratch directory with the live gate enabled.
