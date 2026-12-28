# Gate · Threat modelling

Two jobs are left, and no lesson has shown them to you.

**First, think something through before it's built.** Customers want a *webhook*: when a job is finished, Switchyard calls an address that the customer has registered. So your server will call strangers, at addresses that strangers choose. Write `threats/webhook.json`, in the same form as your model. The code doesn't exist yet, so there are no facts to compare. Teach your tool a new command that checks everything else:

~~~bash
go run ./cmd/threats plan threats/webhook.json
~~~

It ends with an error as long as a question is open. Under `tests`, write the names that the tests *will* have. That's the best to-do list that you can give to whoever builds it.

**Second, notice your suppliers.** A new library is a new way in, too. Make `threats facts` list each module that `go.mod` needs directly, as `needs github.com/...`, and not those marked `// indirect`. Then your check will complain until you've said something about them. Say it.

Then, from your lab directory, run:

~~~bash
bash "$blueprint/3-tracks/security/01-threat-modelling/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate needs Docker, and starts a PostgreSQL and a Redis of its own. It works in copies, attacks only a server that it has started itself, on `127.0.0.1`, and takes about two minutes.

| Check | Passing result |
|---|---|
| Your model | It agrees with your code, and every test that it names passes |
| Suppliers | Each direct module of `go.mod` is a fact |
| The plan | Both borders of the webhook have an answer for all six letters, with at least six threats, and at least one that's worth stopping |
| The running server | The database knows who created a job, Redis tells a stranger nothing, 300 guesses are slowed down, and the log has them in a few lines |
| Sixteen changes | A new route, right, setting, call or supplier. A route that's gone. A typing error in the model. A risk that nobody owns, or whose date is over. A test that's skipped or gone. Four protections that are switched off. Your check notices each one, and says which |

It can't judge whether your stories are good. Show `webhook.json` to somebody, and ask them for the threat that you've missed. If nobody is there, compare it with these questions: Can the address point into our own network? What if the name points somewhere else a second later? How does the customer know that the call is from us? What if they answer very slowly?

You may change how things work inside. What has to stay: the commands and the fields of the model, the names of the lessons' tests, and `ops/lab.sh`.
