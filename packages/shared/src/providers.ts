/**
 * The wire dialect an endpoint speaks.
 *
 * A dialect and not a vendor: `自定义 endpoint` exists for addresses that are not
 * in the registry, and which dialect such an address takes is a second fact
 * about it that no amount of guessing from a host name gives you - one vendor
 * can serve both, DeepSeek at `/v1` and at `/anthropic`.
 */
export type ProviderProtocol = "openai" | "anthropic"

/**
 * What a registered model vendor looks like to the settings panel.
 *
 * Shared because the panel has to know a vendor's credential variable name to
 * ask for it, and the only place that may decide that is the vendor's own
 * profile. Duplicating the list in the frontend is how a UI ends up offering a
 * provider nobody registered, and writing a key under a name the harness never
 * reads is the kind of misconfiguration that shows up as "it still says 未配置".
 */
export interface ProviderSummary {
  id: string
  /** What a person reads; the vendor's own capitalisation, not a slug. */
  label: string
  /**
   * The environment variable this vendor's credential goes under. Shown so the
   * panel can label its field with the name the operator will see in
   * settings.json, and used so it writes the right one.
   */
  keyEnv: string
  /**
   * The variable holding this vendor's endpoint, or null when the address is
   * fixed. Per-vendor names matter: writing a gateway address into another
   * vendor's variable would look configured and do nothing.
   */
  baseUrlEnv: string | null
  /**
   * Empty when this profile has no default to fall back on, which is the panel's
   * cue to stop offering 「默认 xxx」 and start saying 必填. It is not a gap in the
   * data: a vendor nobody knows cannot name a model honestly.
   */
  defaultModel: string
  /**
   * The variable holding the wire dialect, or null when the vendor speaks
   * exactly one. Naming it here rather than hard-coding `ORRERY_CUSTOM_PROTOCOL`
   * in the form is what keeps the panel from writing a variable the harness
   * never reads.
   */
  protocolEnv: string | null
  /**
   * Dialects this vendor accepts, in display order; the **first** is what the
   * harness uses when the variable is unset. Empty when `protocolEnv` is null.
   */
  protocols: ProviderProtocol[]
  /**
   * The endpoint has no compiled-in default, so blank means "nothing", not
   * "unchanged" - and startup refuses it by variable name. A field that says
   * 留空不修改 while the app refuses to start without it teaches the operator to
   * distrust the form.
   */
  endpointRequired: boolean
}

export interface ProviderListResponse {
  /**
   * The provider name the running sidecar was told to use, reported as asked -
   * so a typo is shown as an unregistered name rather than hidden behind
   * whichever vendor happens to be installed.
   */
  active: string
  /**
   * The model id in effect. Not a secret, and needed: switching vendors without
   * seeing the model would leave the previous vendor's id configured with
   * nothing on screen saying so.
   */
  model: string
  /**
   * Whether the operator has declared that this endpoint supports tool calling.
   * Reported rather than guessed - the harness refuses to assume it either way.
   */
  toolCallingDeclared: boolean
  /**
   * The dialect in effect for the selected vendor, or null when that vendor
   * speaks only one. A plain `string` rather than `ProviderProtocol`, because
   * this reports what the process was given: a value that names nothing the
   * vendor accepts comes back as written so the panel can show the mistake, and
   * it is the harness's startup check that refuses it.
   */
  protocol: string | null
  providers: ProviderSummary[]
}
