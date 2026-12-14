# Room heating assessment rules

The heating view assesses the selected room during an observation session. Selecting a room starts a session; the operator may also stop or restart it. A restart discards the previous session from the assessment. Group reads are optional and use only addresses marked readable in the ETS project. The monitor does not write room values.

## Evidence gate

- A value must come from a decoded group write or group response attributed to the selected source device, observed after session start and no older than the configured freshness limit (30 minutes by default).
- An ETS link identifies a possible communication path. A telegram on that path does not prove a receiving device stored the value or acted on it.
- Roles are suggested from ETS object names. If a role has several possible source signals, the operator must choose one. The displayed setpoint and room sensor are not assumed to be the controller's effective setpoint and control temperature.

## Ordered assessment

| Rule | Required evidence | Displayed result |
| --- | --- | --- |
| `demand_unavailable` | No selected, fresh, interpretable controller demand | Heat request undetermined |
| `demand_positive` | Controller demand above zero | Heat requested |
| `demand_zero` | Controller demand equals zero | No heat requested |
| `demand_valve_disagree` | Fresh valve position conflicts with the demand direction | Separate discrepancy note; it does not replace demand status |

When demand is zero, the following explanations may be shown. Inputs must have been observed no later than the zero-demand report. Several explanations can appear together.

| Rule | Required evidence | Strength |
| --- | --- | --- |
| `controller_block_reported` | Selected controller reports `BLOCKED` or `LOCKED` | Controller-reported condition |
| `controller_off_reported` | Selected controller reports `OFF` mode | Controller-reported condition |
| `window_inhibition_possible` | Selected window source reports `OPEN`, and ETS links that address to a writable or updatable input on the selected controller | Possible explanation |
| `setpoint_met_possible` | Operator selected the controller's control temperature and effective setpoint; both have comparable Celsius values, and temperature is at or above setpoint | Possible explanation |
| `reason_undetermined` | None of the above applies | Reason undetermined |

The view shows the matched rules, source telegrams and missing evidence. Later observations are displayed as current room values but cannot be used to explain an earlier demand report. The last setpoint writer is the latest group write seen during the session; it does not establish who chose that value or what effective setpoint the controller uses. Valve position is feedback, not a measurement of heat flow. These rules describe evidence and plausible factors, not the controller's internal decision.
