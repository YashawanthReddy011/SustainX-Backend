# Admin account setup

SustainX has one administrator role: `ADMIN`. There is no `SUPER_ADMIN` role.

## First administrator

Create the first account from a trusted backend deployment or maintenance environment. Do not expose the bootstrap values in frontend code, client requests, or source control. Configure these variables in the backend environment (the same environment that supplies `DATABASE_URL` and `ADMIN_ACCESS_KEY`):

- `BOOTSTRAP_ADMIN_NAME` (required only when the email does not already have an account)
- `BOOTSTRAP_ADMIN_EMAIL`
- `BOOTSTRAP_ADMIN_PASSWORD` (12â€“128 characters)
- `BOOTSTRAP_ADMIN_PHONE` (optional)
- `BOOTSTRAP_ADMIN_DEPARTMENT` (optional)

Run once from `backend`:

```powershell
npm.cmd run bootstrap:admin -- --confirm-initial-admin
```

The script refuses to run without the explicit confirmation flag, requires a configured admin access key, and uses a MongoDB transaction and a unique setup lock to prevent a second initial account. It stores only a password hash. Remove the bootstrap password from the deployment environment after the command completes.

Admin access keys must contain at least 16 characters by default. For an explicitly authorized one-time setup using a shorter configured key, pass `--allow-short-admin-key`; keys shorter than 6 characters remain unsupported.

The new admin signs in at the admin portal with their email, password, and the configured admin access key. Admin access keys remain backend configuration; they are never saved in a user document or bundled into frontend code.

## Single administrator

SustainX allows one administrator account. User Management cannot create or promote another `ADMIN`; the one-time setup also refuses to run after an administrator has been provisioned. Student and Community account creation remains available to authenticated admins.

## Project review

Student submissions retain their project fields and add `submittedBy`, `approvalStatus`, `reviewedBy`, `reviewedAt`, and `reviewNote`. New proposals start in `PENDING` / `PENDING_REVIEW`. Admins can approve and publish, request changes, or reject. A student edit after a change request sends the proposal back to pending review. Only published, active, or completed public projects are included in public listings.
