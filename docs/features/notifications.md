# Notifications

The dashboard sends email notifications for deployment lifecycle events, system health changes, and organizational activity. Notifications require an SMTP server (`MAIL_URL` and `MAIL_FROM` environment variables).

## Events

| Event | Subject | Trigger |
|---|---|---|
| `welcome` | Welcome to Xinity! | User completes email verification |
| `deployment_ready` | Deployment "{name}" is ready | Model deployment starts serving, with at least one replica |
| `deployment_failed` | Deployment "{name}" has failed | Model deployment fails |
| `deployment_degraded` | Deployment "{name}" is degraded | One model of a rollout has no serving replica, so the other one takes all traffic |
| `deployment_down` | Deployment "{name}" is down | The machines a deployment ran on went offline and no other machine can take it, an external deployment's endpoint refuses every key, or the egress policy blocks its endpoint |
| `deployment_created` | New deployment "{name}" created | New deployment is created |
| `node_offline` | Node {host} went offline | Compute node becomes unavailable |
| `node_online` | Node {host} is back online | Compute node comes back online |
| `capacity_warning` | Capacity warning: {X}% utilization | VRAM utilization exceeds 80% |
| `weekly_report` | Weekly Report: {orgName} | Monday 8:00 AM UTC |
| `member_joined` | {name} joined {org} | User joins an organization |
| `member_role_changed` | {name}'s role changed in {org} | User's role is updated |
| `member_removed` | {name} was removed from {org} | User is removed from an organization |

The weekly report includes deployment count, active nodes, total API calls, and the top 5 models by usage.

## User Preferences

Each user controls four notification categories in Settings > Notifications:

| Toggle | Controls |
|---|---|
| **Email Notifications** | Master switch for all categories below, plus organization events (member joined, role changed, member removed) |
| **Model Training Alerts** | Deployment lifecycle events (ready, failed, degraded, down, created) |
| **Weekly Reports** | Weekly usage summaries |
| **API Usage Alerts** | System health events (node offline/online, capacity warning) |

Turning off **Email Notifications** suppresses all other categories too, even if their individual toggles are left on.

The welcome email is sent regardless of preferences, since it fires before a user has any notification settings to configure. It only fires on the email-verification callback, so users whose email is auto-verified (admin-created accounts, CLI onboarding) never receive it.

## Scheduling

The notification scheduler runs two check loops:

- **Every 5 minutes:** Checks deployment status changes, node health changes, and capacity thresholds.
- **Every hour:** Checks whether the weekly report is due (Monday 8 AM UTC).

On startup, the scheduler takes a snapshot of current state without sending notifications to avoid a flood of stale alerts.

The capacity warning fires when VRAM utilization crosses 80% and resets when it drops back below.

## Channels

Currently only email is implemented (via nodemailer). The notification system is designed with a channel abstraction for future extension to Slack, Teams, or other integrations.

Each notification is logged in the database for audit purposes.
