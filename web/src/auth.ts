export type Owner = { email: string | null; getIdToken(): Promise<string> };
type FirebaseConfig = { apiKey: string; authDomain: string; appId: string; projectId: string };

async function cloudAuth(config: FirebaseConfig) {
  if (location.hostname === '127.0.0.1') {
    const url = new URL(location.href);
    url.hostname = 'localhost';
    location.replace(url);
  }

  // 沿用云端 Firebase 模块。本机看板不加载外部脚本。
  const base = 'https://www.gstatic.com/firebasejs/11.10.0/';
  const [app, sdk] = await Promise.all([
    import(/* @vite-ignore */ base + 'firebase-app.js'),
    import(/* @vite-ignore */ base + 'firebase-auth.js'),
  ]);
  const auth = sdk.getAuth(app.initializeApp(config));
  return {
    mode: 'firebase' as const,
    watch: (callback: (user: Owner | null) => void): (() => void) => sdk.onAuthStateChanged(auth, callback),
    async signIn() {
      const provider = new sdk.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await sdk.signInWithPopup(auth, provider);
    },
    signOut: (): Promise<void> => sdk.signOut(auth),
  };
}

export async function loadAuth() {
  const response = await fetch('/auth-config.json');
  if (!response.ok) throw new Error('无法读取登录配置。');
  const config = await response.json();
  const oneTimeKeys = config?.oneTimeKeys;
  if (typeof oneTimeKeys !== 'boolean') throw new Error('服务端缺少凭据配置。');
  if (config.mode === 'local') return { mode: 'local' as const, oneTimeKeys };
  if (config.mode === 'firebase' && config.firebase) {
    return { ...await cloudAuth(config.firebase), oneTimeKeys };
  }
  throw new Error('服务端登录配置不完整。');
}

export type Auth = Awaited<ReturnType<typeof loadAuth>>;
