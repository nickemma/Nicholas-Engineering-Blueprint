# Tenancy and abuse control · Self-check

Answer from memory, then check yourself against the lessons.

## Per lesson

### 01 Issue a tenant access token

1. Which claims come from provisioning, and why is a `tenant` field in the token request ignored?
2. What can anyone holding a token read, and what does its signature prove?
3. Why does the token endpoint compare secret hashes in constant time, and answer every failure with the same `401`?

### 02 Verify the token at the API boundary

4. List the checks between a `Bearer` header and a principal. Which are the library's, and which did you add?
5. Why pin the algorithm, when the key type happened to stop the HS256 attack anyway?
6. What happens to verification when a new key set fails to load?

### 03 Rotate signing keys with overlap

7. In what order do you stage, refresh, activate and retire, and what goes wrong if you skip the refresh?
8. How does the issuer know when a key may be retired? What would a production issuer have to keep across restarts?

### 04 Scope PostgreSQL to the tenant

9. What do `USING` and `WITH CHECK` each protect, and which roles bypass both?
10. Why is the tenant set with `is_local = true`? Describe the request that would read the wrong tenant's row if it weren't.
11. Why does the policy use `nullif(current_setting(…, true), '')`?

### 05 Authorize routes and budget each tenant

12. Which gate decides `401`, `403`, `429` and `404`, and why in that order?
13. Why do a missing job and another tenant's job get the same response?
14. What does a token bucket's burst allow, and what does its refill rate limit?

### 06 Share a bucket across API instances

15. What happens to one tenant's allowance when you add instances with local buckets? Why must the Redis update be one script?
16. Why does the script use Redis's clock, and why are client retries off?
17. When Redis is unavailable, what does the API answer, and what would failing open change?

### 07 Wire and run the lab

18. Which settings does the server check at startup, and why refuse to start rather than fall back?
19. Why did a token from one lab instance fail at the other?

### 08 Verify the tenant and quota boundaries

20. Why does the live test use a one-connection pool, and which bug does it catch that the HTTP checks miss?
21. What does the gate's negative control prove, and why must it fail with an exact message?

### 09 Get workload identities from the platform

22. How does the SPIRE agent know which Pod a process belongs to, and what did the server check before it trusted the agent?
23. Why does the gateway build its TLS configuration on every handshake, and why does it insist on one SPIFFE ID?
24. Why did go-spiffe's ready-made server configuration leave every caller with an empty principal?
25. You delete a registration entry. What stops at once, and what keeps working, for how long?

### 10 Review who can reach what

26. Why do permissions come from configuration and evidence of use from logs and statistics, and never the other way round?
27. The table statistics said no row was ever deleted. Why does the API's login still have `DELETE` on one table?
28. Which grant did the statistics miss entirely, and how did its absence show up?

## From memory

Draw the path from client credentials to a tenant-scoped query and a budget decision. Label the component that decides each refusal (`401`, `403`, `404`, `429`, `503`) and the evidence you'd collect when that decision is wrong. Then run the gate and compare. Then draw lesson 09's path from a process to an SVID, and label who checks what at each hop.

## After the extensions

If you did [Extend what you built](exercises.md#extend-what-you-built), answer these out loud or in writing, as you would to a reviewer:

1. Which decision in your extension would you defend, and what alternative did you reject?
2. What was the hardest bug, and how did you find it?
3. How do you know it works? Name the test or captured run that would fail if someone broke it tomorrow.

For more questions and a place to record your evidence, use the [extended review](extended-review.md).
