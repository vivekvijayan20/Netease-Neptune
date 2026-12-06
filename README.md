# NetEase via Meting for Neptune (Vercel)

Same add-on as the Termux version, hosted as a single Vercel function.

## Deploy
    npm i -g vercel
    vercel login
    vercel --prod

Or push this folder to GitHub and import it at vercel.com/new (no build settings needed).

## Use
In Neptune: Settings -> Audio sources -> Add your own source, then paste

    https://YOUR-PROJECT.vercel.app/manifest.json

Routes: /manifest.json, /search?q=..., /stream/<id>

## Notes
- Audio does not pass through Vercel: /stream returns a NetEase CDN URL after a
  42-byte FLAC header check, so bandwidth use is tiny.
- All users share Vercel's datacenter IP, so NetEase or the Meting resolver may
  rate-limit or geo-block some tracks. Caches are per warm instance only.
- Disable Vercel "Deployment Protection" / password protection for the project,
  or Neptune will get a login page instead of the manifest.
- Tests: npm test
