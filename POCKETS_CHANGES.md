# Changes

One line per change, newest last, each starting with `- `. Pockets shows the
lines added since the last Update as that version's summary.

- Start from the Pockets basic template
- Convert PocketWatch to a v1alpha2 read-only Ethereum validator monitoring stack with Prometheus and pre-built Grafana dashboards
- Pin verified Prometheus v3.5.0 LTS and Grafana 11.6.0 base image tags
- Add PocketWatch web console with Beacon API validator tracking, attestation ribbons, self-hosted push alerts, and Grafana subpath proxy
- Update PocketWatch logo to the clean Diamond Dial Ethereum emblem
- Make PocketWatch favicon transparent and full-size without a dark background tile
- Preserve unsaved form textfields and focus during periodic telemetry refreshes
- Allow adding multiple validators at once via comma, space, or newline-separated input
- Add Observed Withdrawal Sweeps card to the Cockpit page and detect automatic balance-drop sweeps
- Move Sample Preview toggle button into the sidebar above the connection status panel
- Expand Node & Host view with clock sync, iowait, load, swap, temperatures, NVMe IOPS/throughput, disk runway, block rate, execution latency, and sidecar status
- Move original Sample Preview toggle chip above sidebar footer and prevent stale CSS/JS caching after updates
- Declutter Node & Host layout, deduplicate bind-mounted filesystems, and prefer primary CPU/NVMe temperature sensors
- Check GitHub releases for Ethereum client updates with cached badges, Cockpit banner, and optional alert rule
- Add wider spacing around dot separators in update banner and Node & Host cards
- Replace brownish gold-tinted active tab and banner fills with clean slate surface and gold accent bar
- Remove inset gold side accent bars from active tabs, selected cards, and banners
- Highlight client update banner with cool blue callout styling, Update Available pill, and primary CTA buttons
- Align client version and update badges cleanly across card footers and move sidecar pills to their own row
- Tidy Node & Host page with uniform client cards, a combined Host panel, and a cleaner top bar
- Release PocketWatch v1.0.0
- Make Validators tab mobile-friendly with horizontal picker, responsive KPIs, and contained tables
- Remove header Refresh button and align mobile Grafana button opposite the tab title
- Add bottom breathing room to mobile tab bar and keep host metric rate segments together when wrapping
- Align Execution and Consensus metric rows horizontally across side-by-side Node cards
- Release PocketWatch v1.0.1
- Point Pockets link in README to the Pockets GitHub repository
- Harden alerting reliability, proposal tracking, 7d sweep-aware rewards, dynamic chain spec (Gnosis), and read-only Grafana Viewer mode
- Release PocketWatch v1.0.2
- Enable client update checks by default, preserve alert acknowledgements across restarts, and clear alert badge and banner on acknowledge
- Fix inactivity-leak attestation classification, retry failed alert deliveries per channel, harden Grafana Containerfile, add NTFY_URL secret variable, and clarify auth and backup docs
- Add external dead-man's-switch heartbeat monitoring, validator grouping, explicit stale-data warnings, and GitHub Actions CI
- Release PocketWatch v1.0.3
- Detect consensus client versions from Prometheus metrics when Beacon API is unset and refresh GitHub release checks hourly with ETag caching
- Estimate next automatic withdrawal sweep timing per validator from live Beacon sweep cursor and sampled registry density
- Support Prysm strict validator probes, non-blocking sweep sampling, and clearer missing-Beacon-API guidance on Validators tab
- Project estimated ETH payout at next withdrawal sweep from validator reward rate and make Attestation Epoch Ledger scrollable with 7-day local history and filters
- Redesign validator grouping with a collapsible sidebar, Select mode, drag-and-drop, and combined group and All Validators stats
- Replace balance trajectory with a 7-day Daily Rewards chart (attestations, sync committee, proposals, and tips & MEV), highlighted Block Proposals card, and optional read-only Execution Client RPC
- Fix Active Alerts timestamp wrapping, slashed validator status pill precedence, and layout stability across validator selections
- Release PocketWatch v1.0.4
- Keep validator and group KPI labels, values, and subtitles aligned on single lines
- Improve withdrawal sweep ETA accuracy with near-field local sampling, exact countdowns, and EIP-7002 throughput tracking
- Exclude Prometheus history from backups using Compose volume bindings
