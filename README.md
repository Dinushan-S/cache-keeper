# cache-keeper

A Claude Code mod that shows your session's prompt cache in a band above the prompt: how long it stays warm, the context size, the estimated cost to rewrite it, and your usage limits.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install cache-keeper --marketplace Dinushan-S/cache-keeper
```

Answer `y` to add the marketplace, then choose a scope (user scope turns it on in every session).

From a shell:

```
claude plugin install cache-keeper --marketplace Dinushan-S/cache-keeper
```

In the desktop app: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `Dinushan-S/cache-keeper`, then **Add plugin**.

## Use

- **refresh**: renews this session's cache now.
- **keep 3h**: renews the cache automatically for 3 hours while the session is open. It stops early if the pings would cost more than half a rewrite.
- **handoff**: Claude writes `HANDOFF.md` in your project folder, then the mod runs `/clear` and asks Claude to continue from that file in the fresh chat.
  - With [claude-mem](https://github.com/thedotmack/claude-mem), Claude first checks that its memory is up to date, then uses claude-mem's own handoff. Without it, nothing else is needed.
  - Your old chat is kept: use **Undo clear** in the desktop app or `/resume` in the terminal. If `HANDOFF.md` wasn't written, the chat is not cleared.
  - `HANDOFF.md` is a scratch file that is overwritten each time, so you may want it in `.gitignore`.
- `/board`: shows or hides your other sessions, each with its own refresh and keep buttons.

Refresh and keep send small requests to Claude, which count toward your own usage. Dollar figures are estimates.

The mod stores the first 40 characters of each session's first prompt on your computer, to label sessions on the board.
