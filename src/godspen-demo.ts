// The Godspen development checkout runs Vue CLI and its Go API on separate
// loopback ports. Only the two registered services participate in this Demo.
export async function godspenReady(host: string, port: number, apiPort: number): Promise<boolean> {
  const options = { signal: AbortSignal.timeout(3000), redirect: "error" as const };
  try {
    const [login, api] = await Promise.all([
      fetch("http://" + host + ":" + port + "/login.html", options),
      fetch("http://" + host + ":" + apiPort + "/healthy/liveness", options),
    ]);
    return login.ok && api.ok && (await login.text()).includes('src="/login.js"') && (await api.text()).trim() === "OK";
  } catch {
    return false;
  }
}

export function godspenRoute(path: string): "health" | "entry" | "asset" | "api" | undefined {
  if (path === "/health") return "health";
  if (path.startsWith("/api/")) return "api";
  if (path === "/editor.js") return "entry";
  if (/^\/(?:(?:index|login)\.(?:html|js))?$/.test(path)) return "entry";
  // webpack names shared bundles vendors~dashboard~editor.js, etc.
  if (/^\/(?:static\/|tinymce4\.7\.13\/|[\w.~-]+\.(?:js|css|ico)$)/.test(path)) return "asset";
}

export function rewriteGodspenEntry(source: string, path: string, prefix: string): string {
  if (path === "/" || path.endsWith(".html")) {
    return source.replace(/(\b(?:src|href)=["'])\/(?!\/)/g, "$1" + prefix + "/");
  }
  if (path === "/editor.js") {
    // Vue CLI inlines BASE_URL even inside webpack's eval source strings.
    return source.replace(/(\\?["'])\/\1(?=\s*\+\s*'(?:tinymce4\.7\.13\/|babel\.min\.js'|html2canvas\.min\.js'))/g, "$1" + prefix + "/$1");
  }
  // Both Vue CLI entries use webpack 4. Set its chunk base and the local
  // config before startup. Don't connect a remote browser to the dev HMR host.
  return source.replace(/__webpack_require__\.p\s*=\s*["']\/["'];/, `
    __webpack_require__.p = ${JSON.stringify(prefix + "/")};
    var adminConfig = __webpack_require__("./src/config/local.js");
    adminConfig.ADMIN_PATH = window.location.origin + __webpack_require__.p;
    adminConfig.API_PATH = adminConfig.ADMIN_PATH + "api/";
    Object.keys(__webpack_require__.m).forEach(function (id) {
      if (id.startsWith("./node_modules/webpack-dev-server/client/index.js?") ||
          id === "./node_modules/webpack/hot/dev-server.js") __webpack_require__.m[id] = function () {};
    });
  `);
}

// Never forward a Bridge session or adopt a pre-existing direct-login cookie.
// Godspen signs the original cookie names, so remove our namespace upstream.
const cookiePrefix = "godspen_go_";
const authCookie = /^(?:bohe_token(?:\.sig)?|casdoor_oauth_state(?:\.sig)?|password_captcha)=/;

export function godspenRequestCookies(header: string | undefined): string {
  return (header ?? "").split(";").map((item) => item.trim())
    .filter((item) => item.startsWith(cookiePrefix))
    .map((item) => item.slice(cookiePrefix.length))
    .filter((item) => authCookie.test(item)).join("; ");
}

export function godspenResponseCookies(cookies: string[], prefix: string, secure: boolean): string[] {
  return cookies.filter((cookie) => authCookie.test(cookie)).map((cookie) => {
    const [pair, ...attributes] = cookie.split(/;\s*/);
    const lifetime = attributes.filter((item) => /^(?:Expires|Max-Age)=/i.test(item));
    const https = secure || attributes.some((item) => /^Secure$/i.test(item));
    return [cookiePrefix + pair, ...lifetime, "Path=" + prefix + "/api/", "HttpOnly", "SameSite=Lax",
      ...(https ? ["Secure"] : [])].join("; ");
  });
}
