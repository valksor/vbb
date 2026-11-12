export const CONNECT_HOSTED_NOTICE =
  "Accounts and Connect are run by the bb project at getbb.app.";
export const CONNECT_PRIVACY_URL = "https://getbb.app/privacy";

export function ConnectHostedNotice() {
  return (
    <p className="mt-2 text-xs text-muted-foreground">
      {CONNECT_HOSTED_NOTICE}{" "}
      <a
        className="underline underline-offset-2"
        href={CONNECT_PRIVACY_URL}
        rel="noreferrer"
        target="_blank"
      >
        Privacy policy
      </a>
    </p>
  );
}
