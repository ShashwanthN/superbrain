## Summary

<!-- What changed and why? -->

## Testing

<!-- List the checks you ran (remove lines that do not apply). -->

- [ ] Server tests (`cd backend && for f in tests/test_*.py; do .venv/bin/python -m pytest "$f" -q; done`)
- [ ] App type check and link IDs (`cd superbrain-app && npx tsc --noEmit && node scripts/check-link-ids.mjs`)
- [ ] Android unit tests (`cd superbrain-app/android && ./gradlew :app:testDebugUnitTest -PreactNativeArchitectures=x86_64`)
- [ ] Launcher build and syntax check (`cd superbrain-cli && npm run build && node --check bin/superbrain.js && node --check scripts/build.js`)

## Checklist

- [ ] No tokens, API keys, personal addresses, or local paths committed
- [ ] Docs updated if user-facing behavior changed
