import { query } from "../selectors";
import { NATIVE_COMPOSER_CSS } from "./styles";

function themeValue(styles: CSSStyleDeclaration[], names: string[]): string {
  for (const name of names) {
    for (const style of styles) {
      const value = style.getPropertyValue(name).trim();
      if (value) return value;
    }
  }
  return "";
}

function isTransparentColor(value: string): boolean {
  const normalized = value.replace(/\s+/g, "").toLowerCase();
  return (
    !normalized ||
    normalized === "transparent" ||
    normalized === "rgba(0,0,0,0)" ||
    normalized === "rgb(0 0 0/0)"
  );
}

function effectiveBackground(element: HTMLElement): string {
  let current: HTMLElement | null = element;
  while (current) {
    const value = getComputedStyle(current).backgroundColor;
    if (!isTransparentColor(value)) return value;
    current = current.parentElement;
  }
  return "";
}

/** Extends the native composer without changing native editability. */
export class NativeComposerHost {
  private layoutForm: HTMLFormElement | null = null;
  private layoutSurface: HTMLElement | null = null;
  private readonly layoutStyle = document.createElement("style");

  constructor(private readonly overlayHost: HTMLElement) {
    this.layoutStyle.textContent = NATIVE_COMPOSER_CSS;
    document.head.appendChild(this.layoutStyle);
  }

  dispose(): void {
    this.layoutForm?.removeAttribute("data-cfpt-wide");
    this.layoutForm = null;
    this.layoutSurface?.removeAttribute("data-cfpt-surface");
    this.layoutSurface = null;
    this.layoutStyle.remove();
  }

  surface(): HTMLElement | null {
    const body = query("composerSurface");
    if (!(body instanceof HTMLElement)) return null;
    return body.closest<HTMLElement>("[data-composer-radius-variant]") ?? body;
  }

  form(): HTMLFormElement | null {
    const form = query("composerForm");
    return form instanceof HTMLFormElement ? form : null;
  }

  mountOverlay(): void {
    const form = this.form();
    const surface = this.surface();
    if (surface !== this.layoutSurface) {
      this.layoutSurface?.removeAttribute("data-cfpt-surface");
      this.layoutSurface = surface;
      surface?.setAttribute("data-cfpt-surface", "");
    }
    if (form !== this.layoutForm) {
      this.layoutForm?.removeAttribute("data-cfpt-wide");
      this.layoutForm = form;
    }
    if (!form?.parentElement) {
      this.overlayHost.remove();
      return;
    }
    if (!form.hasAttribute("data-cfpt-wide")) form.setAttribute("data-cfpt-wide", "");
    // A sibling shares the composer layout without inheriting native form capture handlers.
    if (form.nextElementSibling !== this.overlayHost) {
      form.insertAdjacentElement("afterend", this.overlayHost);
    }
  }

  syncTheme(): void {
    const surface = this.surface();
    if (!surface) return;
    const form = this.form();
    const submitCandidate = query("sendButton");
    const submit = submitCandidate instanceof HTMLElement ? submitCandidate : null;
    const elements = [surface, form, submit, document.body, document.documentElement].filter(
      (element): element is HTMLElement => element instanceof HTMLElement,
    );
    const styles = elements.map((element) => getComputedStyle(element));
    const surfaceStyle = styles[0];
    if (!surfaceStyle) return;

    const read = (...names: string[]): string => themeValue(styles, names);
    const accent = this.resolveAccent(read, submit);
    this.setThemeVar(
      "--cfpt-native-surface",
      read(
        "--composer-surface-primary",
        "--main-surface-primary",
        "--color-background-composer-surface",
        "--color-surface",
      ) || effectiveBackground(surface),
    );
    this.setThemeVar(
      "--cfpt-native-text",
      read("--text-primary", "--color-text-primary", "--color-text") || surfaceStyle.color,
    );
    const radius = surfaceStyle.borderStartStartRadius || surfaceStyle.borderRadius;
    this.setThemeVar("--cfpt-native-radius", radius === "0px" ? "" : radius);
    this.setThemeVar("--cfpt-accent", accent);
    this.setThemeVar(
      "--cfpt-focus",
      read("--app-color-border-focus", "--focus-ring", "--color-border-focus") || accent,
    );
    this.setThemeVar(
      "--cfpt-field-surface",
      read(
        "--composer-surface-secondary",
        "--main-surface-secondary",
        "--color-surface-secondary",
        "--app-color-background-surface-under",
      ),
    );
    this.setThemeVar(
      "--cfpt-border",
      read("--border-light", "--color-border", "--app-color-border"),
    );
    this.setThemeVar(
      "--cfpt-border-strong",
      read("--border-medium", "--color-border-strong", "--app-color-border-heavy"),
    );
    this.setThemeVar(
      "--cfpt-muted",
      read("--text-secondary", "--color-text-secondary", "--app-color-text-secondary"),
    );
    if (surfaceStyle.colorScheme) this.overlayHost.style.colorScheme = surfaceStyle.colorScheme;
  }

  private resolveAccent(
    read: (...names: string[]) => string,
    submit: HTMLElement | null | undefined,
  ): string {
    return (
      read(
        "--theme-submit-btn-bg",
        "--theme-submit-button-bg",
        "--accent-primary",
        "--accent-color",
        "--color-accent",
        "--color-text-composer-reference",
        "--app-color-border-focus",
        "--app-color-accent-blue",
        "--accent-blue",
      ) ||
      (submit && !isTransparentColor(getComputedStyle(submit).backgroundColor)
        ? getComputedStyle(submit).backgroundColor
        : "")
    );
  }

  private setThemeVar(name: string, value: string): void {
    if (this.overlayHost.style.getPropertyValue(name) === value) return;
    if (value) this.overlayHost.style.setProperty(name, value);
    else this.overlayHost.style.removeProperty(name);
  }
}
