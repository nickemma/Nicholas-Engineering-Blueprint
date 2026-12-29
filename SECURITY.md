# Security

## If you find a hole

Please don't open an issue. Report it privately: go to the repository's [Security tab](https://github.com/nickemma/Nicholas-Engineering-Blueprint/security), and choose **Report a vulnerability**. Only the maintainer sees it.

Say what you did, what happened, and what somebody could do with it. Something half understood is welcome too.

One person looks after this project. You'll hear back as soon as that person has read it, usually within a week. If the hole is real, you'll be told when it's fixed, and you'll be named in the fix if you want to be.

## What counts

| Yes | No |
|---|---|
| The website and its accounts: somebody can see or change what isn't theirs | Code that a lesson breaks on purpose, and says so |
| Our workflows: a pull request can get at a secret, or at the repository | A missing header that changes nothing for anybody |
| A command in a lesson that puts the learner's computer in danger, without a warning | A finding from a scanner, without what it means |
| A gate that says "passed" to a system that isn't safe | |

Please test with your own account and your own computer. Don't look at other people's data, and don't try how much traffic the website can take.

## The labs

Many lessons build something weak first, attack it, and then repair it. These programs listen on your own computer only, and they aren't meant for the internet. If you find one that listens to more than that, it's a hole. Tell us.
