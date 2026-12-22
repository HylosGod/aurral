# Ready-to-post drafts (not posted yet)

Public posts happen under your account, so nothing here is published until
you say so. Edit freely - placeholders are in `<angle brackets>`.

## 1. Your own repo (Discussions, "Show and tell" category)

**Title:** Aurral for Android - a native shell for the fork, with an embedded tailnet

**Body:**

> I maintain a fork of Aurral (the server side: multi-provider metadata beyond
> MusicBrainz, account requests with admin approval, listen-and-identify) and I
> built an Android client for it: https://github.com/HylosGod/aurral-android
>
> The idea is different from a classic native client: the app is a thin native
> shell around the server's own UI, so it always matches the server version -
> no version pinning - and every fork feature shows up automatically.
>
> What it adds on top of the WebView:
> - **Embedded tailnet**: Tailscale's userspace stack (`tsnet`) runs inside the
>   app with a loopback proxy - no Tailscale app, no system VPN. The auth key
>   is deleted after the first join.
> - **One-tap tailnet access**: the phone requests access, an admin approves,
>   and the server mints a short-lived tagged key via its OAuth client. Nobody
>   creates or sends keys by hand.
> - **Account requests** from the sign-in page, with approval or auto-approval
>   for devices that joined through the tailnet.
> - **Background playback** with media controls, artwork and a like action in
>   the notification.
>
> It works with any Aurral server (stock or fork); the fork-only extras simply
> appear when the server has them. APK, source and docs:
> https://github.com/HylosGod/aurral-android
>
> Happy to answer questions about the tsnet integration - it took a few
> Android-specific fixes (netlink is blocked, /tmp isn't writable for Go).

## 2. Upstream repo (if a "Show and tell"/community category exists)

**Title:** Android shell for the server UI + embedded tailnet (unofficial)

**Body:**

> I've been building an unofficial Android client for my Aurral fork and
> wanted to share the approach since it may be useful to others:
> https://github.com/HylosGod/aurral-android
>
> Instead of re-implementing screens natively, it embeds the server's web UI
> in a chromeless WebView and adds the native pieces: a media foreground
> service for background playback + lock-screen controls, an embedded
> Tailscale node (tsnet) so the server is reachable without the Tailscale app,
> and notifications that deep-link into admin pages.
>
> The server side is my fork (https://github.com/HylosGod/aurral) but the app
> itself works against stock Aurral too - nothing is pinned to one version.
> No music is shipped; it is a client only. MIT licensed, source public.

## 3. Short version for a README badge line or profile post

> **Aurral for Android** - unofficial native shell for your Aurral server with
> an embedded tailnet (no second app) and one-tap tailnet access. Works with
> stock and forked servers. https://github.com/HylosGod/aurral-android
