# Credit Guard Operator Dashboard (`@credit-guard/dashboard`)

Browser/operator view model and accessible HTML renderer for:
- Cognito MFA operator sign-in (never storing or rendering Step Functions `taskToken`s)
- Free-plan credit expiry & Paid-plan budget exposure onboarding
- Protected workload window & evidence coverage inspection
- Dry-run cap preview, approval, decline, explicit undo, and notifications

## Local Installation & Verification

```powershell
pnpm install --offline
pnpm build
pnpm test
```

## Cleanup

Remove build artifacts locally without touching AWS:

```powershell
Remove-Item -Recurse -Force services/dashboard/dist
```
