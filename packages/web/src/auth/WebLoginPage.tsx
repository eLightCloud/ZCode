import { useApplicationBrand } from "@zcode/ui";
import { ZCodeAppLogo } from "@zcode/ui/app-logo";
import {
  WebRegionalLoginActions,
  type WebRegionalLoginActionsProps,
} from "#src/auth/WebRegionalLoginActions.js";
import { getWebAuthCopy } from "./webAuthLocale.js";

interface WebLoginPageProps {
  onLogin: WebRegionalLoginActionsProps["onLogin"];
}

export function WebLoginPage({ onLogin }: WebLoginPageProps) {
  const copy = getWebAuthCopy();
  const brand = useApplicationBrand();

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-4 py-8 text-foreground">
      <section className="w-full max-w-sm rounded-lg border border-card-border bg-card p-5 shadow-sm">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent text-ui-xs font-semibold text-foreground">
            {brand ? <brand.Mark className="size-6" /> : <ZCodeAppLogo className="size-6" />}
          </div>
          <div className="min-w-0">
            <div className="text-ui-xs font-medium text-foreground">{copy.brand}</div>
            <h1 className="text-ui-lg font-medium text-foreground">{copy.loginTitle}</h1>
          </div>
        </div>
        <p className="mb-5 text-ui-xs leading-6 text-foreground-subtle">{copy.loginDescription}</p>
        <WebRegionalLoginActions onLogin={onLogin} />
      </section>
    </main>
  );
}
