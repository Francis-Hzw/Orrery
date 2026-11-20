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
  defaultModel: string
}

export interface ProviderListResponse {
  /**
   * The provider name the running sidecar was told to use, reported as asked -
   * so a typo is shown as an unregistered name rather than hidden behind
   * whichever vendor happens to be installed.
   */
  active: string
  providers: ProviderSummary[]
}
