# Supabase

This directory holds the local configuration for your Supabase project, along with the migrations, functions, and seed data you add over time. Commit it to version control, but leave out local CLI state such as `.temp/` and any file with secrets, like `functions/.env`.

Run `supabase --help` to see what the CLI can do, or read the [local development guide](https://supabase.com/docs/guides/local-development).

## Account emails

In the hosted project, open **Authentication → Emails**. Paste `templates/recovery.html` into **Reset password**, which is the email requested by **Forgot password?**. Paste `templates/password_changed_notification.html` into **Password changed** under **Security**, then enable that notification. Under **Authentication → Sign In / Providers → Email**, enable **Require current password**. Supabase skips that check during password recovery.

Under **Security**, use `templates/identity_linked_notification.html` for **Sign-in method linked** and `templates/identity_unlinked_notification.html` for **Sign-in method removed**. Enable each notification after updating its template.

### Welcome email

1. In **Resend → Templates**, import `templates/welcome.html` and publish it. The Edge Function uses its template ID and sends through `mail.systemsblueprint.tech`.
2. In **Supabase → Edge Functions → Secrets**, set `RESEND_API_KEY` to a sending key for that domain, `RESEND_WELCOME_TEMPLATE_ID` to the published template ID, and `WELCOME_WEBHOOK_SECRET` to a generated random secret.
3. From `site/`, run `npx supabase db push --remote` and `npx supabase functions deploy send-welcome` against the linked project.
4. In **Database Webhooks**, create an HTTP POST webhook for `INSERT` on `public.welcome_emails`. Use `https://YOUR_PROJECT_REF.supabase.co/functions/v1/send-welcome`, a timeout of at least 10 seconds, and set the `x-welcome-webhook-secret` header to the same `WELCOME_WEBHOOK_SECRET` value.

Use a fresh account to test. The trigger queues welcome emails when an address is first confirmed, including signups where the OAuth provider already confirmed it. Existing accounts are not backfilled. The `sent_at` column records when Resend accepted the email. Repeating a webhook within Resend's 24-hour idempotency window uses the same delivery key.

[Supabase](https://supabase.com) is an open source Postgres development platform.
