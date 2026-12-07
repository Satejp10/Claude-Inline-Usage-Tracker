# Claude Inline Usage Tracker (patched)

A userscript that shows a small usage bar under the Claude chat box, so you can see how much of your plan's usage you've used without opening settings.

> **This is an unofficial, patched copy. I did not write this script.**
> All the real work belongs to the original author. I only patched it so it works again on the current claude.ai, and I did that with AI tools. Use it at your own risk.

## Credit

- **Original author:** Tianyi Zhang (LMFuture), credited in the script as "Niko"
- **Original script:** [Claude Inline Usage Tracker on Greasy Fork](https://greasyfork.org/en/scripts/567949-claude-inline-usage-tracker)
- **Original license:** GNU General Public License v3.0

If the original script gets updated and works again, please use and support the original instead of this copy.

## What I changed (3.0.11)

The original (3.0.10) broke after claude.ai changed its styling. The patch:

- Fixes the bar and panel being invisible or see-through. claude.ai renamed the color variables the script relied on, so the colors are now read from the page's real styles, with fallbacks.
- Keeps the details panel open when you move your mouse into it.
- Stops the chat box from getting stuck faded out after the page redraws the bar.
- Makes finding the chat box more reliable, and adds support for `claude.com`.
- Points auto-updates at this repo instead of Greasy Fork, so the original's updates don't silently replace this patch (and the other way round).

## Install

1. Install a userscript manager such as [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Open the raw script: [claude-inline-usage-tracker.user.js](https://raw.githubusercontent.com/Satejp10/Claude-Inline-Usage-Tracker/main/claude-inline-usage-tracker.user.js). Your userscript manager should offer to install it.
3. If you have the original Greasy Fork version installed, turn it off first so they don't both run.
4. Reload claude.ai.

## Disclaimer

- Not affiliated with, endorsed by, or supported by Anthropic or the original author.
- Patched with AI tools. I tested it lightly, not thoroughly. It may break, show wrong numbers, or stop working whenever claude.ai changes.
- The script runs in your browser on claude.ai and reads your usage from Claude's own web API while you're logged in. It doesn't send your data anywhere else, but read the code yourself if you care.
- Provided "as is", with no warranty of any kind. See the [license](LICENSE).

## License

GNU General Public License v3.0, same as the original. See [LICENSE](LICENSE).
