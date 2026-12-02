# Triple Strat alerts

Automatic Discord alerts for the Triple Strat rules (Asia fade, London fade with Asia bias, Strat Claude 2).
GitHub Actions fetches NQ bars (Yahoo Finance), runs the rules (`backtest/live/run.js`), renders a chart and posts to Discord.

Secrets needed in the repository settings: `DISCORD_WEBHOOK`, `DISCORD_MENTION` (Discord user id to ping).

Test locally (dry run, posts nothing):

    cd backtest
    python live/fetch.py
    node live/run.js

Not financial advice.
