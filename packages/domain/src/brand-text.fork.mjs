const CLI = "vbb";
const NPM_PACKAGE = "@valksor/vbb";
const FENCE_LINE = /^\s*(?:```|~~~)/u;
const FENCED_COMMAND_LINE = /^(\s*(?:\$ )?)bb(?= [a-z<[-])/u;
const CORE_COMMAND_LINE =
  /^(\s*(?:\$ )?)bb(?= (?:thread|plugin|settings|terminal|terminal-handoff|project|machine|environment|marketplace|server|maintenance|provider|theme|updates|spend|space|prompt-history|run-in-terminal|status|skill|guide|file|voice)(?![\w-]))/u;
const INLINE_COMMAND = /`bb(?= [a-z<])/gu;
const NPX_PACKAGE_RUN = /npx -p bb-app@latest bb(?![\w-])/gu;
const NPX_LAUNCH = /npx bb-app(?![\w-])/gu;
const LAUNCHER_COMMAND =
  /(?<![\w@/.-])bb-app (?=(?:start|stop|config|env|client|host-daemon)(?![\w-]))/gu;
const LOCAL_BIN_LINK = /~\/\.local\/bin\/bb(?![\w-])/gu;

function rewriteOutsideFence(line) {
  return line
    .replace(CORE_COMMAND_LINE, `$1${CLI}`)
    .replace(INLINE_COMMAND, `\`${CLI}`);
}

function rewriteInsideFence(line) {
  return line.replace(FENCED_COMMAND_LINE, `$1${CLI}`);
}

export function rewriteBrandText(text) {
  let insideFence = false;
  const lines = text.split("\n").map((line) => {
    if (FENCE_LINE.test(line)) {
      insideFence = !insideFence;
      return line;
    }
    return insideFence ? rewriteInsideFence(line) : rewriteOutsideFence(line);
  });
  return lines
    .join("\n")
    .replace(NPX_PACKAGE_RUN, `npx -p ${NPM_PACKAGE}@latest ${CLI}`)
    .replace(NPX_LAUNCH, `npx ${NPM_PACKAGE}`)
    .replace(LAUNCHER_COMMAND, `${CLI} `)
    .replace(LOCAL_BIN_LINK, `~/.local/bin/${CLI}`);
}

export const BRAND_TEXT_CLI = CLI;
export const BRAND_TEXT_NPM_PACKAGE = NPM_PACKAGE;
