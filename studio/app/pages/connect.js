// @ts-check
import { api } from '../api.js';
import { h, icon, pageHeader, replace, copyText } from '../dom.js';
import { highlight } from '../highlight.js';

/**
 * Connect (design 09): from "I have a project" to a running app. Pick a framework or language;
 * get the install command, the environment variables and the code. Database connection strings,
 * per-environment setup, and instructions for AI coding assistants. Only the public key is shown:
 * the service key and the database password never appear here.
 */

/** @param {string} text */
const copy = (text) => void copyText(text);

/** A code block with a copy button. @param {string} label @param {string} text */
function block(label, text) {
  return h(
    'div',
    { class: 'code-block' },
    h(
      'div',
      { class: 'row-between' },
      h('small', { class: 'muted' }, label),
      h(
        'button',
        { class: 'ghost small', onclick: () => copy(text), 'aria-label': `Copy ${label}` },
        icon('download'),
        ' Copy',
      ),
    ),
    h('pre', { class: 'code' }, text),
  );
}

// Install commands as each client's README gives them: the libraries are installed from the
// repository (a package built from a clone, or a git dependency), never by a bare registry name.
// Packing builds the client, which needs TypeScript: it is installed into the clone only.
export const JS_INSTALL =
  'git clone --depth 1 https://github.com/ICOFCUCAM/Bauta && npm install --prefix Bauta/packages/client --no-save typescript@5 && npm pack ./Bauta/packages/client && npm install ./bauta-client-*.tgz';
export const PY_INSTALL = 'pip install "bauta @ git+https://github.com/ICOFCUCAM/Bauta#subdirectory=clients/python"';
export const DART_INSTALL = `# pubspec.yaml
dependencies:
  bauta:
    git:
      url: https://github.com/ICOFCUCAM/Bauta
      path: clients/dart`;
export const KOTLIN_INSTALL = `# once: git clone https://github.com/ICOFCUCAM/Bauta && (cd Bauta/clients/kotlin && gradle publishToMavenLocal)
// build.gradle.kts
repositories { mavenLocal() }
dependencies { implementation("io.github.icofcucam:bauta-kotlin:0.10.0") }`;

/**
 * Each target: how to install, which environment variables (with the framework's public prefix),
 * the file they go in, and the code.
 * @type {Record<string, { label: string; group: string; note?: string; install: string; envFile: string; env: (url: string, key: string) => string; dbEnv?: (databaseUrl: string) => string; code: string; lang: string }>}
 */
export const TARGETS = {
  nextjs: {
    label: 'Next.js (App Router)',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env.local',
    env: (u, k) => `NEXT_PUBLIC_BAUTA_URL=${u}\nNEXT_PUBLIC_BAUTA_ANON_KEY=${k}`,
    lang: 'ts',
    code: `// lib/bauta.ts
import { createClient } from '@bauta/client';
import type { Database } from './database.types'; // bauta types > lib/database.types.ts

export const bauta = createClient<Database>(
  process.env.NEXT_PUBLIC_BAUTA_URL!,
  process.env.NEXT_PUBLIC_BAUTA_ANON_KEY!,
);

// app/page.tsx (a server component)
import { bauta } from '@/lib/bauta';

export default async function Page() {
  const { data: todos } = await bauta.from('todos').select('id, title');
  return <ul>{todos?.map((t) => <li key={t.id}>{t.title}</li>)}</ul>;
}`,
  },
  react: {
    label: 'React (Vite)',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env.local',
    env: (u, k) => `VITE_BAUTA_URL=${u}\nVITE_BAUTA_ANON_KEY=${k}`,
    lang: 'tsx',
    code: `// src/bauta.ts
import { createClient } from '@bauta/client';

export const bauta = createClient(import.meta.env.VITE_BAUTA_URL, import.meta.env.VITE_BAUTA_ANON_KEY);

// src/Todos.tsx
import { useEffect, useState } from 'react';
import { bauta } from './bauta';

export function Todos() {
  const [todos, setTodos] = useState<{ id: number; title: string }[]>([]);
  useEffect(() => {
    bauta.from('todos').select('id, title').then(({ data }) => setTodos(data ?? []));
  }, []);
  return <ul>{todos.map((t) => <li key={t.id}>{t.title}</li>)}</ul>;
}`,
  },
  vue: {
    label: 'Vue',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env.local',
    env: (u, k) => `VITE_BAUTA_URL=${u}\nVITE_BAUTA_ANON_KEY=${k}`,
    lang: 'vue',
    code: `<!-- src/components/Todos.vue -->
<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { createClient } from '@bauta/client';

const bauta = createClient(import.meta.env.VITE_BAUTA_URL, import.meta.env.VITE_BAUTA_ANON_KEY);
const todos = ref<{ id: number; title: string }[]>([]);
onMounted(async () => {
  const { data } = await bauta.from('todos').select('id, title');
  todos.value = data ?? [];
});
</script>

<template>
  <ul><li v-for="t in todos" :key="t.id">{{ t.title }}</li></ul>
</template>`,
  },
  svelte: {
    label: 'SvelteKit',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env',
    env: (u, k) => `PUBLIC_BAUTA_URL=${u}\nPUBLIC_BAUTA_ANON_KEY=${k}`,
    lang: 'ts',
    code: `// SvelteKit 3. On SvelteKit 2 leave out src/env.ts and import from '$env/static/public'
// and '$lib/bauta' instead.

// src/env.ts
import { defineEnvVars } from '@sveltejs/kit/env';

export const variables = defineEnvVars({
  PUBLIC_BAUTA_URL: { public: true, static: true },
  PUBLIC_BAUTA_ANON_KEY: { public: true, static: true },
});

// src/lib/bauta.ts
import { createClient } from '@bauta/client';
import { PUBLIC_BAUTA_URL, PUBLIC_BAUTA_ANON_KEY } from '$app/env/public';

export const bauta = createClient(PUBLIC_BAUTA_URL, PUBLIC_BAUTA_ANON_KEY);

// src/routes/+page.ts
import { bauta } from '#lib/bauta';

export async function load() {
  const { data: todos } = await bauta.from('todos').select('id, title');
  return { todos: todos ?? [] };
}`,
  },
  node: {
    label: 'Node.js (server)',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env',
    env: (u, k) =>
      `BAUTA_URL=${u}\nBAUTA_ANON_KEY=${k}\n# Server-only code that must bypass row level security uses the service key instead.\n# Keep it in your secret manager; never ship it to a browser or app.\n# BAUTA_SERVICE_KEY=...`,
    lang: 'ts',
    code: `import { createClient } from '@bauta/client';

const bauta = createClient(process.env.BAUTA_URL!, process.env.BAUTA_ANON_KEY!);

// Act as the signed-in user (row level security applies to them):
const { data } = await bauta.auth.signInWithPassword({ email, password });
const { data: todos } = await bauta.from('todos').select('*');`,
  },
  flutter: {
    label: 'Flutter / Dart',
    group: 'Mobile',
    install: DART_INSTALL,
    envFile: '--dart-define (or a config file kept out of git)',
    env: (u, k) => `flutter run --dart-define=BAUTA_URL=${u} --dart-define=BAUTA_ANON_KEY=${k}`,
    lang: 'dart',
    code: `import 'package:bauta/bauta.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart'; // flutter pub add flutter_secure_storage

final db = Bauta(
  const String.fromEnvironment('BAUTA_URL'),
  const String.fromEnvironment('BAUTA_ANON_KEY'),
  sessionStorage: SecureStore(), // keeps the session in the Keychain / Keystore
);

// SessionStorage is three methods; this one uses flutter_secure_storage.
class SecureStore implements SessionStorage {
  final _s = const FlutterSecureStorage();
  @override
  Future<String?> read(String key) => _s.read(key: key);
  @override
  Future<void> write(String key, String value) => _s.write(key: key, value: value);
  @override
  Future<void> delete(String key) => _s.delete(key: key);
}

final todos = await db.from('todos').select('id,title').order('id', ascending: false);`,
  },
  kotlin: {
    label: 'Kotlin / Android',
    group: 'Mobile',
    install: KOTLIN_INSTALL,
    envFile: 'local.properties → BuildConfig',
    env: (u, k) => `bauta.url=${u}\nbauta.anonKey=${k}`,
    lang: 'kotlin',
    code: `val db = Bauta(BuildConfig.BAUTA_URL, BuildConfig.BAUTA_ANON_KEY)

@Serializable data class Todo(val id: Int, val title: String)

val todos = db.from("todos").select("id,title").execute().decodeList<Todo>()`,
  },
  swift: {
    label: 'Swift / iOS',
    group: 'Mobile',
    install: '.package(url: "https://github.com/ICOFCUCAM/Bauta", branch: "main")',
    envFile: 'Config.xcconfig (not committed)',
    env: (u, k) => `BAUTA_URL = ${u.replace('://', ':/$()/')}\nBAUTA_ANON_KEY = ${k}`,
    lang: 'swift',
    code: `import Bauta

let db = Bauta(url: Bundle.main.object(forInfoDictionaryKey: "BAUTA_URL") as! String,
                   key: Bundle.main.object(forInfoDictionaryKey: "BAUTA_ANON_KEY") as! String)

struct Todo: Codable { let id: Int; let title: String }
let todos: [Todo] = try await db.from("todos").select("id,title").execute().decode()`,
  },
  python: {
    label: 'Python',
    group: 'Languages',
    install: PY_INSTALL,
    envFile: '.env',
    env: (u, k) => `BAUTA_URL=${u}\nBAUTA_ANON_KEY=${k}`,
    lang: 'python',
    code: `import os
from bauta import create_client

db = create_client(os.environ["BAUTA_URL"], os.environ["BAUTA_ANON_KEY"])

todos = db.table("todos").select("id,title").order("id", desc=True).limit(10).execute().data`,
  },
  csharp: {
    label: '.NET (C#)',
    group: 'Languages',
    install:
      'git clone --depth 1 https://github.com/ICOFCUCAM/Bauta && dotnet add reference Bauta/clients/csharp/src/Bauta/Bauta.csproj',
    envFile: 'appsettings.json or environment variables',
    env: (u, k) => `BAUTA_URL=${u}\nBAUTA_ANON_KEY=${k}`,
    lang: 'csharp',
    code: `using BautaBase;

var db = new BautaClient(Environment.GetEnvironmentVariable("BAUTA_URL")!, Environment.GetEnvironmentVariable("BAUTA_ANON_KEY")!);
await db.Auth.SignInWithPasswordAsync(email: "ada@example.com", password: "...");

List<Todo> todos = await db.From("todos").Select("id,title").Order("id", ascending: false).Limit(10).GetAsync<Todo>();

// Live changes, Broadcast and Presence over one WebSocket
await db.Realtime.SubscribeAsync("todos", c => Console.WriteLine(c.Event + " " + c.RecordAs<Todo>()?.Title));

public sealed class Todo
{
    public long Id { get; set; }
    public string Title { get; set; } = "";
}`,
  },
  javascript: {
    label: 'JavaScript / TypeScript',
    group: 'Languages',
    install: JS_INSTALL,
    envFile: '.env',
    env: (u, k) => `BAUTA_URL=${u}\nBAUTA_ANON_KEY=${k}`,
    lang: 'ts',
    code: `import { createClient } from '@bauta/client';

const bauta = createClient(BAUTA_URL, BAUTA_ANON_KEY);
const { data, error } = await bauta.from('todos').select('*').eq('done', false);`,
  },
  nextjs_app: {
    label: 'Next.js (App Router, signed-in users)',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env.local',
    env: (u, k) => `NEXT_PUBLIC_BAUTA_URL=${u}\nNEXT_PUBLIC_BAUTA_ANON_KEY=${k}`,
    lang: 'ts',
    code: `// The session lives in cookies, so server components, route handlers and the browser
// all see the same signed-in user.

// lib/bauta/server.ts
import { cookies } from 'next/headers';
import { createServerClient } from '@bauta/client';

export async function createClient() {
  const store = await cookies();
  return createServerClient(process.env.NEXT_PUBLIC_BAUTA_URL!, process.env.NEXT_PUBLIC_BAUTA_ANON_KEY!, {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => {
        // Server components can't set cookies; the middleware below refreshes them instead.
        try {
          for (const { name, value, options } of list) store.set(name, value, options);
        } catch {}
      },
    },
  });
}

// lib/bauta/client.ts
'use client';
import { createBrowserClient } from '@bauta/client';

export const createClient = () =>
  createBrowserClient(process.env.NEXT_PUBLIC_BAUTA_URL!, process.env.NEXT_PUBLIC_BAUTA_ANON_KEY!);

// middleware.ts: keeps the session fresh on every request
import { NextResponse, type NextRequest } from 'next/server';
import { createServerClient } from '@bauta/client';

export async function middleware(request: NextRequest) {
  let response = NextResponse.next({ request });
  const bauta = createServerClient(process.env.NEXT_PUBLIC_BAUTA_URL!, process.env.NEXT_PUBLIC_BAUTA_ANON_KEY!, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (list) => {
        for (const { name, value } of list) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of list) response.cookies.set(name, value, options);
      },
    },
  });
  await bauta.auth.getUser();
  return response;
}

export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'] };`,
  },
  nextjs_pages: {
    label: 'Next.js (Pages Router)',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env.local',
    env: (u, k) => `NEXT_PUBLIC_BAUTA_URL=${u}\nNEXT_PUBLIC_BAUTA_ANON_KEY=${k}`,
    lang: 'tsx',
    code: `// lib/bauta.ts
import { createClient } from '@bauta/client';

export const bauta = createClient(process.env.NEXT_PUBLIC_BAUTA_URL!, process.env.NEXT_PUBLIC_BAUTA_ANON_KEY!);

// pages/index.tsx
import type { GetServerSideProps } from 'next';
import { bauta } from '@/lib/bauta';

type Todo = { id: number; title: string };

export const getServerSideProps: GetServerSideProps<{ todos: Todo[] }> = async () => {
  const { data } = await bauta.from('todos').select('id, title');
  return { props: { todos: data ?? [] } };
};

export default function Home({ todos }: { todos: Todo[] }) {
  return <ul>{todos.map((t) => <li key={t.id}>{t.title}</li>)}</ul>;
}`,
  },
  react_router: {
    label: 'React Router (framework mode) / Remix',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env',
    env: (u, k) => `BAUTA_URL=${u}\nBAUTA_ANON_KEY=${k}`,
    lang: 'tsx',
    code: `// app/bauta.server.ts
import { createServerClient, serializeCookie } from '@bauta/client';

export function createClient(request: Request) {
  const headers = new Headers();
  const bauta = createServerClient(process.env.BAUTA_URL!, process.env.BAUTA_ANON_KEY!, {
    cookies: {
      getAll: () =>
        (request.headers.get('Cookie') ?? '')
          .split(';')
          .map((c) => c.trim())
          .filter(Boolean)
          .map((c) => ({ name: c.slice(0, c.indexOf('=')), value: c.slice(c.indexOf('=') + 1) })),
      setAll: (list) => {
        for (const { name, value, options } of list) headers.append('Set-Cookie', serializeCookie(name, value, options));
      },
    },
  });
  return { bauta, headers };
}

// app/routes/_index.tsx
import type { Route } from './+types/_index';
import { createClient } from '~/bauta.server';

export async function loader({ request }: Route.LoaderArgs) {
  const { bauta, headers } = createClient(request);
  const { data: todos } = await bauta.from('todos').select('id, title');
  return Response.json({ todos: todos ?? [] }, { headers });
}

export default function Index({ loaderData }: Route.ComponentProps) {
  return <ul>{loaderData.todos.map((t: any) => <li key={t.id}>{t.title}</li>)}</ul>;
}`,
  },
  cra: {
    label: 'Create React App',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env.local',
    env: (u, k) => `REACT_APP_BAUTA_URL=${u}\nREACT_APP_BAUTA_ANON_KEY=${k}`,
    lang: 'tsx',
    code: `// src/bauta.ts
import { createClient } from '@bauta/client';

export const bauta = createClient(process.env.REACT_APP_BAUTA_URL!, process.env.REACT_APP_BAUTA_ANON_KEY!);

// src/App.tsx
import { useEffect, useState } from 'react';
import { bauta } from './bauta';

export default function App() {
  const [todos, setTodos] = useState<{ id: number; title: string }[]>([]);
  useEffect(() => {
    bauta.from('todos').select('id, title').then(({ data }) => setTodos(data ?? []));
  }, []);
  return <ul>{todos.map((t) => <li key={t.id}>{t.title}</li>)}</ul>;
}`,
  },
  nuxt: {
    label: 'Nuxt',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env',
    env: (u, k) => `NUXT_PUBLIC_BAUTA_URL=${u}\nNUXT_PUBLIC_BAUTA_ANON_KEY=${k}`,
    lang: 'ts',
    code: `// nuxt.config.ts
export default defineNuxtConfig({
  runtimeConfig: { public: { bautaUrl: '', bautaAnonKey: '' } },
});

// plugins/bauta.ts
import { createClient } from '@bauta/client';

export default defineNuxtPlugin(() => {
  const { bautaUrl, bautaAnonKey } = useRuntimeConfig().public;
  return { provide: { bauta: createClient(bautaUrl, bautaAnonKey) } };
});

// pages/index.vue
<script setup lang="ts">
const { $bauta } = useNuxtApp();
const { data: todos } = await useAsyncData('todos', async () => {
  const { data } = await $bauta.from('todos').select('id, title');
  return data ?? [];
});
</script>

<template>
  <ul><li v-for="t in todos" :key="t.id">{{ t.title }}</li></ul>
</template>`,
  },
  astro: {
    label: 'Astro',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env',
    env: (u, k) => `PUBLIC_BAUTA_URL=${u}\nPUBLIC_BAUTA_ANON_KEY=${k}`,
    lang: 'astro',
    code: `// src/lib/bauta.ts
import { createClient } from '@bauta/client';

export const bauta = createClient(import.meta.env.PUBLIC_BAUTA_URL, import.meta.env.PUBLIC_BAUTA_ANON_KEY);

---
// src/pages/index.astro
import { bauta } from '../lib/bauta';
const { data: todos } = await bauta.from('todos').select('id, title');
---
<ul>{todos?.map((t) => <li>{t.title}</li>)}</ul>`,
  },
  angular: {
    label: 'Angular',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: 'src/environments/environment.ts',
    env: (u, k) => `export const environment = {\n  bautaUrl: '${u}',\n  bautaAnonKey: '${k}',\n};`,
    lang: 'ts',
    code: `// src/app/bauta.service.ts
import { Injectable } from '@angular/core';
import { createClient } from '@bauta/client';
import { environment } from '../environments/environment';

@Injectable({ providedIn: 'root' })
export class BautaService {
  readonly client = createClient(environment.bautaUrl, environment.bautaAnonKey);

  async todos() {
    const { data } = await this.client.from('todos').select('id, title');
    return data ?? [];
  }
}

// src/app/todos.component.ts
import { Component, inject, signal, type OnInit } from '@angular/core';
import { BautaService } from './bauta.service';

@Component({
  selector: 'app-todos',
  template: \`<ul>@for (t of todos(); track t.id) {<li>{{ t.title }}</li>}</ul>\`,
})
export class TodosComponent implements OnInit {
  private bauta = inject(BautaService);
  todos = signal<{ id: number; title: string }[]>([]);
  async ngOnInit() {
    this.todos.set(await this.bauta.todos());
  }
}`,
  },
  solid: {
    label: 'Solid.js',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env.local',
    env: (u, k) => `VITE_BAUTA_URL=${u}\nVITE_BAUTA_ANON_KEY=${k}`,
    lang: 'tsx',
    code: `// src/bauta.ts
import { createClient } from '@bauta/client';

export const bauta = createClient(import.meta.env.VITE_BAUTA_URL, import.meta.env.VITE_BAUTA_ANON_KEY);

// src/App.tsx
import { createResource, For } from 'solid-js';
import { bauta } from './bauta';

const fetchTodos = async () => (await bauta.from('todos').select('id, title')).data ?? [];

export default function App() {
  const [todos] = createResource(fetchTodos);
  return <ul><For each={todos()}>{(t) => <li>{t.title}</li>}</For></ul>;
}`,
  },
  tanstack: {
    label: 'TanStack Start',
    group: 'Frameworks',
    install: JS_INSTALL,
    envFile: '.env',
    env: (u, k) => `VITE_BAUTA_URL=${u}\nVITE_BAUTA_ANON_KEY=${k}`,
    lang: 'tsx',
    code: `// src/bauta.ts
import { createClient } from '@bauta/client';

export const bauta = createClient(import.meta.env.VITE_BAUTA_URL, import.meta.env.VITE_BAUTA_ANON_KEY);

// src/routes/index.tsx
import { createFileRoute } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { bauta } from '../bauta';

const getTodos = createServerFn({ method: 'GET' }).handler(async () => {
  const { data } = await bauta.from('todos').select('id, title');
  return data ?? [];
});

export const Route = createFileRoute('/')({
  loader: () => getTodos(),
  component: () => {
    const todos = Route.useLoaderData();
    return <ul>{todos.map((t) => <li key={t.id}>{t.title}</li>)}</ul>;
  },
});`,
  },
  refine: {
    label: 'Refine',
    group: 'Frameworks',
    note: 'Refine has no BautaBase data provider. This setup uses Refine’s own Supabase data provider (@refinedev/supabase, a third-party package, not a BautaBase SDK), which works because BautaBase’s REST and Realtime APIs are Supabase-compatible.',
    install: 'npm install @refinedev/core @refinedev/supabase',
    envFile: '.env.local',
    env: (u, k) => `VITE_BAUTA_URL=${u}\nVITE_BAUTA_ANON_KEY=${k}`,
    lang: 'tsx',
    code: `// Refine's Supabase data provider works with BautaBase's Supabase-compatible API.
// src/App.tsx
import { Refine } from '@refinedev/core';
import { dataProvider, liveProvider } from '@refinedev/supabase';
import { createClient } from '@refinedev/supabase';

const client = createClient(import.meta.env.VITE_BAUTA_URL, import.meta.env.VITE_BAUTA_ANON_KEY);

export default function App() {
  return (
    <Refine
      dataProvider={dataProvider(client)}
      liveProvider={liveProvider(client)}
      resources={[{ name: 'todos', list: '/todos' }]}
    />
  );
}`,
  },
  flask: {
    label: 'Flask (Python)',
    group: 'Frameworks',
    install: `${PY_INSTALL} flask`,
    envFile: '.env',
    env: (u, k) => `BAUTA_URL=${u}\nBAUTA_ANON_KEY=${k}`,
    lang: 'python',
    code: `import os
from flask import Flask, jsonify
from bauta import create_client

app = Flask(__name__)
db = create_client(os.environ["BAUTA_URL"], os.environ["BAUTA_ANON_KEY"])

@app.get("/todos")
def todos():
    rows = db.table("todos").select("id,title").order("id", desc=True).execute().data
    return jsonify(rows)`,
  },
  aspnet: {
    label: 'ASP.NET Core & Blazor (C#)',
    group: 'Frameworks',
    install:
      'git clone --depth 1 https://github.com/ICOFCUCAM/Bauta && dotnet add reference Bauta/clients/csharp/src/Bauta/Bauta.csproj',
    envFile: 'appsettings.json',
    env: (u, k) => `{\n  "BautaBase": { "Url": "${u}", "AnonKey": "${k}" }\n}`,
    lang: 'csharp',
    code: `// Program.cs: one shared client
using BautaBase;

builder.Services.AddSingleton(new BautaClient(builder.Configuration["BautaBase:Url"]!, builder.Configuration["BautaBase:AnonKey"]!));

// An API endpoint that queries as the calling user (row-level security applies)
app.MapGet("/todos", async (HttpContext http, BautaClient bauta) =>
{
    var token = http.Request.Headers.Authorization.ToString().Replace("Bearer ", "");
    using var db = bauta.WithAccessToken(token);
    return await db.From("todos").Select("id,title").GetAsync<Todo>();
});

// Pages/Todos.razor (Blazor): sign-in, the session and live updates come from the client
@inject BautaClient Db
@code {
    List<Todo> todos = new();
    protected override async Task OnInitializedAsync()
    {
        todos = await Db.From("todos").Select("id,title").Order("id", ascending: false).GetAsync<Todo>();
        await Db.Realtime.SubscribeAsync("todos", c => InvokeAsync(() =>
        {
            todos.Insert(0, c.RecordAs<Todo>()!);
            StateHasChanged();
        }), "INSERT");
    }
}
<ul>@foreach (var t in todos) { <li>@t.Title</li> }</ul>`,
  },
  expo: {
    label: 'Expo (React Native)',
    group: 'Mobile',
    install: `${JS_INSTALL} && npx expo install @react-native-async-storage/async-storage react-native-url-polyfill`,
    envFile: '.env',
    env: (u, k) => `EXPO_PUBLIC_BAUTA_URL=${u}\nEXPO_PUBLIC_BAUTA_ANON_KEY=${k}`,
    lang: 'tsx',
    code: `// lib/bauta.ts
import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient } from '@bauta/client';

export const bauta = createClient(process.env.EXPO_PUBLIC_BAUTA_URL!, process.env.EXPO_PUBLIC_BAUTA_ANON_KEY!, {
  storage: AsyncStorage, // keeps people signed in between app launches
});

// app/index.tsx
import { useEffect, useState } from 'react';
import { FlatList, Text } from 'react-native';
import { bauta } from '../lib/bauta';

export default function Todos() {
  const [todos, setTodos] = useState<{ id: number; title: string }[]>([]);
  useEffect(() => {
    bauta.from('todos').select('id, title').then(({ data }) => setTodos(data ?? []));
  }, []);
  return <FlatList data={todos} keyExtractor={(t) => String(t.id)} renderItem={({ item }) => <Text>{item.title}</Text>} />;
}`,
  },
  ionic_react: {
    label: 'Ionic React',
    group: 'Mobile',
    install: JS_INSTALL,
    envFile: '.env',
    env: (u, k) => `VITE_BAUTA_URL=${u}\nVITE_BAUTA_ANON_KEY=${k}`,
    lang: 'tsx',
    code: `// src/bauta.ts
import { createClient } from '@bauta/client';

export const bauta = createClient(import.meta.env.VITE_BAUTA_URL, import.meta.env.VITE_BAUTA_ANON_KEY);

// src/pages/Home.tsx
import { IonContent, IonItem, IonLabel, IonList, IonPage, useIonViewWillEnter } from '@ionic/react';
import { useState } from 'react';
import { bauta } from '../bauta';

export default function Home() {
  const [todos, setTodos] = useState<{ id: number; title: string }[]>([]);
  useIonViewWillEnter(() => {
    bauta.from('todos').select('id, title').then(({ data }) => setTodos(data ?? []));
  });
  return (
    <IonPage><IonContent><IonList>
      {todos.map((t) => <IonItem key={t.id}><IonLabel>{t.title}</IonLabel></IonItem>)}
    </IonList></IonContent></IonPage>
  );
}`,
  },
  ionic_angular: {
    label: 'Ionic Angular',
    group: 'Mobile',
    install: JS_INSTALL,
    envFile: 'src/environments/environment.ts',
    env: (u, k) =>
      `export const environment = {\n  production: false,\n  bautaUrl: '${u}',\n  bautaAnonKey: '${k}',\n};`,
    lang: 'ts',
    code: `// src/app/bauta.service.ts
import { Injectable } from '@angular/core';
import { createClient } from '@bauta/client';
import { environment } from '../environments/environment';

@Injectable({ providedIn: 'root' })
export class BautaService {
  readonly client = createClient(environment.bautaUrl, environment.bautaAnonKey);

  async todos() {
    const { data } = await this.client.from('todos').select('id, title');
    return data ?? [];
  }
}

// src/app/home/home.page.ts
export class HomePage {
  todos: { id: number; title: string }[] = [];
  constructor(private bauta: BautaService) {}
  async ionViewWillEnter() {
    this.todos = await this.bauta.todos();
  }
}`,
  },
  unity: {
    label: 'Unity (C#)',
    group: 'Mobile',
    install:
      'dotnet publish Bauta/clients/csharp/src/Bauta -c Release -f netstandard2.1 -o unity-plugins   # then copy the DLLs into Assets/Plugins (see the C# client README)',
    envFile: 'BautaConfig.cs',
    env: (u, k) =>
      `public static class BautaConfig {\n  public const string Url = "${u}";\n  public const string AnonKey = "${k}";\n}`,
    lang: 'csharp',
    code: `using BautaBase;
using UnityEngine;

public class Todo { public long Id { get; set; } public string Title { get; set; } = ""; }

public class Todos : MonoBehaviour
{
    static readonly BautaClient Db = new BautaClient(BautaConfig.Url, BautaConfig.AnonKey);

    async void Start()
    {
        if (await Db.Auth.GetSessionAsync() == null) await Db.Auth.SignInAnonymouslyAsync();
        foreach (var t in await Db.From("todos").Select("id,title").GetAsync<Todo>()) Debug.Log(t.Title);

        // Registered on the main thread, so the callback may touch GameObjects.
        await Db.Realtime.SubscribeAsync("todos", c => Debug.Log("New: " + c.RecordAs<Todo>()?.Title), "INSERT");
        var room = Db.Channel("room:lobby");
        room.OnBroadcast("move", m => Debug.Log(m.Payload));
        await room.SubscribeAsync();
    }

    void OnApplicationQuit() => Db.Dispose();
}`,
  },
  pg_node: {
    label: 'Node.js (pg)',
    group: 'Direct database drivers',
    install: 'npm install pg',
    envFile: '.env',
    env: () => '',
    lang: 'ts',
    code: `import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const { rows } = await pool.query('select id, title from public.todos order by id desc limit $1', [10]);`,
  },
  psycopg: {
    label: 'Python (psycopg)',
    group: 'Direct database drivers',
    install: 'pip install "psycopg[binary,pool]"',
    envFile: '.env',
    env: () => '',
    lang: 'python',
    code: `import os
import psycopg

# BautaBase's pooler keeps prepared statements working; behind an outside transaction pooler without that, add prepare_threshold=None.
with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
    rows = conn.execute("select id, title from public.todos order by id desc limit %s", (10,)).fetchall()`,
  },
  golang: {
    label: 'Go (pgx)',
    group: 'Direct database drivers',
    install: 'go get github.com/jackc/pgx/v5',
    envFile: '.env',
    env: () => '',
    lang: 'go',
    code: `package main

import (
	"context"
	"fmt"
	"os"

	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, os.Getenv("DATABASE_URL"))
	if err != nil {
		panic(err)
	}
	defer pool.Close()

	rows, _ := pool.Query(ctx, "select id, title from public.todos order by id desc limit 10")
	for rows.Next() {
		var id int64
		var title string
		_ = rows.Scan(&id, &title)
		fmt.Println(id, title)
	}
}`,
  },
  jdbc: {
    label: 'Java (JDBC)',
    group: 'Direct database drivers',
    dbEnv: (u) => `JDBC_URL=${jdbcUrl(u)}`,
    install: 'Maven: org.postgresql:postgresql',
    envFile: '.env',
    env: () => '',
    lang: 'java',
    code: `// JDBC wants jdbc:postgresql://host:port/db with the user and password as properties.
// From postgres://user:pass@host:port/db, that is:
//   jdbc:postgresql://host:port/db?user=user&password=pass&sslmode=require
import java.sql.*;

public class Todos {
    public static void main(String[] args) throws SQLException {
        try (Connection c = DriverManager.getConnection(System.getenv("JDBC_URL"));
             PreparedStatement st = c.prepareStatement("select id, title from public.todos order by id desc limit 10");
             ResultSet rs = st.executeQuery()) {
            while (rs.next()) System.out.println(rs.getLong("id") + " " + rs.getString("title"));
        }
    }
}`,
  },
  dotnet: {
    label: '.NET (Npgsql)',
    group: 'Direct database drivers',
    dbEnv: (u) => `DATABASE_CONNECTION=${npgsqlConnection(u)}`,
    install: 'dotnet add package Npgsql   # Npgsql 11 needs .NET 10; on .NET 8 or 9 add --version "10.*"',
    envFile: 'appsettings.json',
    env: () => '',
    lang: 'csharp',
    code: `// Npgsql accepts key=value connection strings:
//   Host=host;Port=5432;Database=postgres;Username=user;Password=pass;SSL Mode=Require
using Npgsql;

await using var dataSource = NpgsqlDataSource.Create(Environment.GetEnvironmentVariable("DATABASE_CONNECTION")!);
await using var cmd = dataSource.CreateCommand("select id, title from public.todos order by id desc limit 10");
await using var reader = await cmd.ExecuteReaderAsync();
while (await reader.ReadAsync())
    Console.WriteLine($"{reader.GetInt64(0)} {reader.GetString(1)}");`,
  },
  php: {
    label: 'PHP (PDO)',
    group: 'Direct database drivers',
    install: 'The pdo_pgsql extension (php-pgsql)',
    envFile: '.env',
    env: () => '',
    lang: 'php',
    code: `<?php
// PDO wants pgsql:host=...;port=...;dbname=... with the user and password separately.
$url = parse_url(getenv('DATABASE_URL'));
$pdo = new PDO(
    sprintf('pgsql:host=%s;port=%d;dbname=%s;sslmode=prefer', $url['host'], $url['port'] ?? 5432, ltrim($url['path'], '/')),
    urldecode($url['user']),
    urldecode($url['pass'] ?? ''),
    [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION],
);
foreach ($pdo->query('select id, title from public.todos order by id desc limit 10') as $row) {
    echo $row['id'], ' ', $row['title'], PHP_EOL;
}`,
  },
  prisma: {
    label: 'Prisma',
    group: 'ORMs (direct database access)',
    install:
      'npm install prisma@7 @prisma/client@7 @prisma/adapter-pg@7 dotenv && npx prisma db pull && npx prisma generate',
    envFile: '.env',
    env: () => '',
    lang: 'ts',
    code: `// prisma.config.ts
import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: { url: env('DIRECT_URL') }, // direct, for db pull and migrations
});

// prisma/schema.prisma
generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}

datasource db {
  provider = "postgresql"
}

// src/db.ts: the app connects through the pooled (transaction mode) URL
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

// Prisma connects as a database role, not as an API user: row level security
// only applies if that role is subject to it. Keep schema changes in BautaBase
// migrations (bauta migration new) rather than prisma migrate.`,
  },
  drizzle: {
    label: 'Drizzle',
    group: 'ORMs (direct database access)',
    install: 'npm install drizzle-orm postgres && npm install -D drizzle-kit',
    envFile: '.env',
    env: () => '',
    lang: 'ts',
    code: `// db.ts
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

// BautaBase's pooler keeps prepared statements working; behind an outside transaction pooler without that, pass { prepare: false }.
const client = postgres(process.env.DATABASE_URL!);
export const db = drizzle(client);

// npx drizzle-kit pull --dialect postgresql --url "$DATABASE_URL"  # writes drizzle/schema.ts from your database`,
  },
  sqlalchemy: {
    label: 'SQLAlchemy',
    group: 'ORMs (direct database access)',
    install: 'pip install sqlalchemy "psycopg[binary]"',
    envFile: '.env',
    env: () => '',
    lang: 'python',
    code: `import os
from sqlalchemy import create_engine, text

url = os.environ["DATABASE_URL"].replace("postgresql://", "postgresql+psycopg://", 1)
engine = create_engine(url, pool_pre_ping=True)

with engine.connect() as conn:
    rows = conn.execute(text("select id, title from public.todos limit 10")).all()`,
  },
  psql: {
    label: 'psql',
    group: 'ORMs (direct database access)',
    install: 'Any PostgreSQL client',
    envFile: '',
    env: () => '',
    lang: 'sh',
    code: `psql "$DATABASE_URL"`,
  },
};

/** postgres://user:pass@host:port/db?x → jdbc:postgresql://host:port/db?user=…&password=…&x @param {string} u */
export function jdbcUrl(u) {
  try {
    const p = new URL(u);
    const q = new URLSearchParams(p.search);
    if (p.username) q.set('user', decodeURIComponent(p.username));
    if (p.password) q.set('password', decodeURIComponent(p.password));
    return `jdbc:postgresql://${p.host}${p.pathname}?${q}`;
  } catch {
    return u;
  }
}

/** postgres://user:pass@host:port/db → Host=…;Port=…;Database=…;Username=…;Password=… @param {string} u */
export function npgsqlConnection(u) {
  try {
    const p = new URL(u);
    const parts = [
      `Host=${p.hostname}`,
      `Port=${p.port || 5432}`,
      `Database=${decodeURIComponent(p.pathname.slice(1)) || 'postgres'}`,
      `Username=${decodeURIComponent(p.username)}`,
      p.password ? `Password=${decodeURIComponent(p.password)}` : null,
      p.searchParams.get('sslmode') ? `SSL Mode=${p.searchParams.get('sslmode')}` : null,
    ];
    return parts.filter(Boolean).join(';');
  } catch {
    return u;
  }
}

/** Instructions for AI coding assistants (AGENTS.md / CLAUDE.md / .cursorrules). @param {any} c */
export function agentInstructions(c) {
  return `# Backend: BautaBase

This app uses BautaBase (a self-hosted, Supabase-compatible backend): PostgreSQL with a REST API,
auth, storage, realtime and Edge Functions.

- API URL: ${c.api_url}
- Client: \`@bauta/client\` (JS/TS), \`bauta\` (Python, Dart), \`bauta-kotlin\`, Swift package \`Bauta\`.
  The API follows Supabase's conventions: \`createClient(url, anonKey)\`, \`.from('table').select()\`, \`auth.signInWithPassword\`.
- Exposed schemas: ${c.schemas.join(', ')} (others with \`Accept-Profile\` / \`Content-Profile\`).

## Rules

1. **Only the anon (public) key goes into client code.** The service key bypasses row level
   security: never put it in a browser, mobile app, repository or log.
2. **Every table the API exposes needs row level security and policies.** Write the policy with
   the table: \`alter table x enable row level security;\` then \`create policy ... using (auth.uid() = user_id)\`.
3. **Schema changes go in migrations**, never ad hoc: \`bauta migration new <description>\` writes
   \`bauta/migrations/NNNN_description.sql\` (with an optional \`.down.sql\`); \`bauta migration up --dry-run\`
   checks it; \`bauta migration up\` applies it. After changing the schema in Studio, \`bauta migration pull <description>\`.
4. Regenerate types after schema changes: \`bauta types > src/database.types.ts\`.
5. Destructive SQL (DROP, TRUNCATE, DELETE/UPDATE without WHERE, disabling RLS) needs a human's review;
   \`bauta migration up\` refuses it without \`--allow-danger\`.
6. Server-side secrets for Edge Functions: \`bauta secrets set NAME=value\`; read them with \`Deno.env.get\`.

## Useful commands

- \`bauta start\`: the local stack (API on :54321, Studio at /studio)
- \`bauta schema export --format markdown\`: the schema, documented
- \`bauta migration drift\`: what differs between the database and the migrations
`;
}

/**
 * MCP client configurations for the BautaBase MCP server (design 10). The token goes in an
 * environment variable, so configuration files can be committed without it.
 * @param {string} url the API URL
 */
export function mcpConfigs(url) {
  const endpoint = `${url}/mcp`;
  return {
    'Claude Code': {
      note: 'Run in your project; Claude Code reads BAUTA_MCP_TOKEN from your environment.',
      file: 'terminal',
      text: `claude mcp add --transport http --scope project bauta ${endpoint} --header "Authorization: Bearer \${BAUTA_MCP_TOKEN}"`,
    },
    Cursor: {
      note: 'Cursor expands ${env:...} from your environment.',
      file: '.cursor/mcp.json',
      text: JSON.stringify(
        {
          mcpServers: { bauta: { url: endpoint, headers: { Authorization: 'Bearer ${env:BAUTA_MCP_TOKEN}' } } },
        },
        null,
        2,
      ),
    },
    'VS Code': {
      note: 'VS Code asks for the token once and stores it securely.',
      file: '.vscode/mcp.json',
      text: JSON.stringify(
        {
          inputs: [{ type: 'promptString', id: 'bauta-token', description: 'BautaBase MCP token', password: true }],
          servers: {
            bauta: { type: 'http', url: endpoint, headers: { Authorization: 'Bearer ${input:bauta-token}' } },
          },
        },
        null,
        2,
      ),
    },
    'GitHub Copilot (VS Code)': {
      note: 'Copilot agent mode in VS Code uses the same file as VS Code above: commit it, and each person enters their own token.',
      file: '.vscode/mcp.json',
      text: JSON.stringify(
        {
          inputs: [{ type: 'promptString', id: 'bauta-token', description: 'BautaBase MCP token', password: true }],
          servers: {
            bauta: { type: 'http', url: endpoint, headers: { Authorization: 'Bearer ${input:bauta-token}' } },
          },
        },
        null,
        2,
      ),
    },
    Codex: {
      note: 'Codex reads the token from the environment variable you name.',
      file: '~/.codex/config.toml',
      text: `[mcp_servers.bauta]
url = "${endpoint}"
bearer_token_env_var = "BAUTA_MCP_TOKEN"`,
    },
    'Gemini CLI': {
      note: 'Gemini CLI expands $VARIABLES from your environment in settings.json.',
      file: '.gemini/settings.json',
      text: JSON.stringify(
        { mcpServers: { bauta: { httpUrl: endpoint, headers: { Authorization: 'Bearer $BAUTA_MCP_TOKEN' } } } },
        null,
        2,
      ),
    },
    OpenCode: {
      note: 'OpenCode substitutes {env:NAME} with the environment variable.',
      file: 'opencode.json',
      text: JSON.stringify(
        {
          $schema: 'https://opencode.ai/config.json',
          mcp: {
            bauta: { type: 'remote', url: endpoint, headers: { Authorization: 'Bearer {env:BAUTA_MCP_TOKEN}' } },
          },
        },
        null,
        2,
      ),
    },
    Windsurf: {
      note: 'Windsurf expands ${env:NAME} in its MCP configuration.',
      file: '~/.codeium/windsurf/mcp_config.json',
      text: JSON.stringify(
        { mcpServers: { bauta: { serverUrl: endpoint, headers: { Authorization: 'Bearer ${env:BAUTA_MCP_TOKEN}' } } } },
        null,
        2,
      ),
    },
    Goose: {
      note: 'Or run goose configure → Add extension → Remote extension (Streamable HTTP) and paste the URL and header.',
      file: '~/.config/goose/config.yaml',
      text: `extensions:
  bauta:
    name: bauta
    type: streamable_http
    uri: ${endpoint}
    headers:
      Authorization: Bearer <your token>
    enabled: true
    timeout: 300`,
    },
    // Each client's own documented format for a remote (Streamable HTTP) server:
    // Factory docs.factory.com/cli/configuration/mcp, Antigravity antigravity.google/docs/mcp,
    // Devin docs.devin.ai/cli/extensibility/mcp/configuration (Devin Desktop reads the same files),
    // Kimi Code kimi.com/code/docs/en/kimi-code-cli/customization/mcp, Grok docs.grok.com/build/features/mcp-servers,
    // Warp docs.warp.dev/agent-platform/capabilities/mcp.
    Factory: {
      note: 'Droid expands ${NAME} in header values from your environment. Keep the token in the user file, not in a committed .factory/mcp.json.',
      file: '~/.factory/mcp.json',
      text: JSON.stringify(
        {
          mcpServers: {
            bauta: { type: 'http', url: endpoint, headers: { Authorization: 'Bearer ${BAUTA_MCP_TOKEN}' } },
          },
        },
        null,
        2,
      ),
    },
    Antigravity: {
      note: 'Open it from the agent panel: … → MCP Servers → Manage MCP Servers → View raw config. Antigravity doesn’t read environment variables in headers, so the token goes in this file, which is outside your project. Or leave headers out: Antigravity then signs in through Studio (OAuth).',
      file: '~/.gemini/config/mcp_config.json',
      text: JSON.stringify(
        { mcpServers: { bauta: { serverUrl: endpoint, headers: { Authorization: 'Bearer <your token>' } } } },
        null,
        2,
      ),
    },
    'Devin Desktop': {
      note: 'Devin Desktop and the Devin CLI read the same files. The .local file is git-ignored, so the token stays out of the repository; .devin/mcp_config.json is the shared one.',
      file: '.devin/mcp_config.local.json',
      text: JSON.stringify(
        {
          mcpServers: {
            bauta: { url: endpoint, transport: 'http', headers: { Authorization: 'Bearer <your token>' } },
          },
        },
        null,
        2,
      ),
    },
    'Kimi Code': {
      note: 'Kimi Code reads the bearer token from the environment variable named in bearerTokenEnvVar. Or ~/.kimi-code/mcp.json for every project.',
      file: '.kimi-code/mcp.json',
      text: JSON.stringify({ mcpServers: { bauta: { url: endpoint, bearerTokenEnvVar: 'BAUTA_MCP_TOKEN' } } }, null, 2),
    },
    Grok: {
      note: 'Grok Build expands ${VAR} in headers from your environment. Or ~/.grok/config.toml for every project.',
      file: '.grok/config.toml',
      text: `[mcp_servers.bauta]
url = "${endpoint}"
headers = { Authorization = "Bearer \${BAUTA_MCP_TOKEN}" }`,
    },
    Warp: {
      note: 'Paste it in Settings → Agents → MCP servers → + Add, or save it as ~/.warp/.mcp.json. Warp keeps the token in its settings.',
      file: 'Settings → Agents → MCP servers',
      text: JSON.stringify(
        { mcpServers: { bauta: { url: endpoint, headers: { Authorization: 'Bearer <your token>' } } } },
        null,
        2,
      ),
    },
    ...Object.fromEntries(
      [
        ['Claude Desktop', 'claude_desktop_config.json (Settings → Developer → Edit config)'],
        ['Kiro', '.kiro/settings/mcp.json'],
      ].map(([name, file]) => [
        name,
        {
          note: 'Connected through the mcp-remote bridge, which works with any client that runs local (stdio) MCP servers. Put your token in the env block, or leave it out and export BAUTA_MCP_AUTH yourself.',
          file,
          text: JSON.stringify(
            {
              mcpServers: {
                bauta: {
                  command: 'npx',
                  args: ['-y', 'mcp-remote', endpoint, '--header', 'Authorization:${BAUTA_MCP_AUTH}'],
                  env: { BAUTA_MCP_AUTH: 'Bearer <your token>' },
                },
              },
            },
            null,
            2,
          ),
        },
      ]),
    ),
    'Claude.ai': {
      note: 'No token: Claude signs in through Studio, where a team member approves it with full or read-only access (never more than their role). The server must be reachable from the internet over https. The connector then also works in the Claude desktop and mobile apps.',
      file: 'claude.ai → Settings → Connectors',
      text: `1. Settings → Connectors → Add custom connector
2. Name: BautaBase
   Remote MCP server URL: ${endpoint}
3. Add, then Connect: Claude opens BautaBase Studio to sign in and approve
4. In a chat, turn the BautaBase connector on from the tools menu`,
    },
    ChatGPT: {
      note: 'No token: ChatGPT signs in through Studio with OAuth, and a team member approves it. Custom MCP apps need developer mode, which ChatGPT offers on some plans. The server must be reachable from the internet over https.',
      file: 'chatgpt.com → Settings → Apps',
      text: `1. Settings → Apps → Advanced settings: turn on Developer mode
2. Create app
   Name: BautaBase
   MCP server URL: ${endpoint}
   Authentication: OAuth
3. Create, then sign in: ChatGPT opens BautaBase Studio to approve it
4. In a chat, choose BautaBase from the + menu (Developer mode)`,
    },
    fx: {
      note: 'fx signs in through your browser the first time it connects (OAuth): no token in the file.',
      file: '~/.fx/mcp.json',
      text: JSON.stringify({ mcp: { bauta: { type: 'http', url: endpoint } } }, null, 2),
    },
    omp: {
      note: 'omp (oh-my-pi) signs in through your browser the first time it connects (OAuth): no token in the file.',
      file: '.omp/mcp.json',
      text: JSON.stringify({ mcpServers: { bauta: { type: 'http', url: endpoint } } }, null, 2),
    },
    'Other clients': {
      note: 'Any client that speaks MCP over Streamable HTTP; for stdio-only clients, bridge with mcp-remote.',
      file: 'settings',
      text: `URL:     ${endpoint}
Header:  Authorization: Bearer <token>
         (or no header: clients that support MCP authorization sign in through Studio)

# stdio bridge:
npx mcp-remote ${endpoint} --header "Authorization: Bearer \${BAUTA_MCP_TOKEN}"`,
    },
  };
}

/** What each way of connecting is for. */
const METHODS = {
  direct: {
    label: 'Direct connection',
    when: 'Long-lived servers, migrations, pg_dump, LISTEN/NOTIFY and anything that keeps session state.',
    note: 'Each client holds a real PostgreSQL connection, so the server’s connection limit is the ceiling.',
  },
  transaction: {
    label: 'Transaction pooler',
    when: 'Serverless and edge functions, and many short-lived app instances.',
    note: 'Connections are shared between clients per transaction. BautaBase’s built-in pooler keeps prepared statements and SET working; LISTEN and session advisory locks don’t carry from one transaction to the next. Behind another transaction pooler, also turn off prepared statements.',
  },
  session: {
    label: 'Session pooler',
    when: 'Apps that need session features but connect through the pooler, e.g. from networks that can’t reach the database directly.',
    note: 'Each client keeps its pooled connection for the whole session, so it behaves like a direct connection.',
  },
};

/**
 * The connection methods this server offers (direct, transaction pooler, session pooler), one at a time.
 * @param {any} db
 */
function connectionMethods(db) {
  /** @type {{ id: 'direct' | 'transaction' | 'session'; url: string }[]} */
  const offered = db.methods ?? [{ id: 'direct', url: db.direct }];
  let current = offered[0].id;
  const body = h('div');
  const draw = () => {
    const m = METHODS[current];
    const o = offered.find((x) => x.id === current);
    replace(
      body,
      o
        ? block(`${m.label}`, o.url)
        : h(
            'p',
            { class: 'muted' },
            current === 'session'
              ? 'The session pooler is off. Set POOLER_SESSION_PORT (e.g. 5433) and restart to turn on BautaBase’s built-in pooler in session mode, or point DATABASE_POOLER_SESSION_URL at your own.'
              : 'The transaction pooler is off. For serverless functions or many app servers, set POOLER_PORT (e.g. 6543) and restart to turn on BautaBase’s built-in pooler, or point DATABASE_POOLER_URL at your own.',
          ),
      h('p', null, h('strong', null, 'Use it for: '), m.when),
      h('p', { class: 'muted' }, m.note),
    );
  };
  draw();
  return h(
    'div',
    { class: 'connect-methods' },
    h(
      'div',
      { class: 'segmented', role: 'tablist', 'aria-label': 'Connection method' },
      /** @type {const} */ (['direct', 'transaction', 'session']).map((id) =>
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': String(id === current),
            onclick: (/** @type {Event} */ e) => {
              current = id;
              for (const b of /** @type {HTMLElement} */ (e.currentTarget).parentElement?.children ?? [])
                b.setAttribute('aria-selected', String(b === e.currentTarget));
              draw();
            },
          },
          METHODS[id].label,
          offered.some((x) => x.id === id) ? '' : ' (not set up)',
        ),
      ),
    ),
    body,
  );
}

/**
 * One MCP client's setup at a time, chosen from a list.
 * @param {Record<string, { note: string; file: string; text: string }>} configs
 */
function mcpPicker(configs) {
  const names = Object.keys(configs);
  const body = h('div');
  const show = (/** @type {string} */ name) => {
    const x = configs[name];
    replace(body, h('p', { class: 'fine muted' }, x.note), block(x.file, x.text));
  };
  const select = h(
    'select',
    {
      'aria-label': 'MCP client',
      onchange: (/** @type {Event} */ e) => show(/** @type {HTMLSelectElement} */ (e.target).value),
    },
    names.map((n) => h('option', { value: n }, n)),
  );
  show(names[0]);
  return h('div', null, h('label', { class: 'inline' }, h('span', null, 'Client '), select), body);
}

/** The five ways to connect (M4.C4), each its own tab with a guided setup. */
const KINDS = /** @type {const} */ ([
  ['framework', 'Framework', 'A web or mobile app, with the BautaBase client library.', 'nextjs'],
  ['server', 'Server', 'Server code and scripts, with the BautaBase client library.', 'node'],
  ['direct', 'Direct', 'A PostgreSQL driver or psql, straight to the database.', 'psql'],
  ['orm', 'ORM', 'An ORM over a direct database connection.', 'prisma'],
  ['mcp', 'MCP', 'AI coding agents, through BautaBase’s MCP server.', ''],
]);
/** @typedef {typeof KINDS[number][0]} Kind */
/** @type {Record<Kind, Parameters<typeof icon>[0]>} */
const KIND_ICONS = { framework: 'columns', server: 'topology', direct: 'database', orm: 'table', mcp: 'agent' };
const SERVER_TARGETS = new Set(['node', 'flask', 'aspnet', 'python', 'csharp', 'javascript']);
/** Which tab a target belongs to. @param {string} id @returns {Kind} */
export function kindOf(id) {
  const t = TARGETS[id];
  if (!t) return 'framework';
  if (t.group === 'Direct database drivers' || id === 'psql') return 'direct';
  if (t.group.startsWith('ORMs')) return 'orm';
  return SERVER_TARGETS.has(id) ? 'server' : 'framework';
}

/** The JavaScript package managers, and how each adds a package or runs a tool. */
const PMS = /** @type {const} */ (['npm', 'pnpm', 'yarn', 'bun']);
/**
 * An npm install line for another package manager: `npm install x` adds, `npx` runs. Steps that
 * build the client from a clone (`npm install --prefix …`, `npm pack`) stay npm, which ships with Node.
 * @param {string} cmd @param {string} pm
 */
export function forPackageManager(cmd, pm) {
  if (pm === 'npm') return cmd;
  const add = { pnpm: 'pnpm add', yarn: 'yarn add', bun: 'bun add' }[pm];
  const run = { pnpm: 'pnpm dlx', yarn: 'yarn dlx', bun: 'bunx' }[pm];
  return cmd.replace(/\bnpm (?:install|i) (?!--prefix)(?=\S)/g, `${add} `).replace(/\bnpx (?=\S)/g, `${run} `);
}
const usesNpm = (/** @type {string} */ install) => /\bnpm (?:install|i) |\bnpx /.test(install);

const EXT = /** @type {Record<string, string>} */ ({
  ts: 'index.ts',
  tsx: 'App.tsx',
  js: 'index.js',
  python: 'main.py',
  dart: 'main.dart',
  kotlin: 'Main.kt',
  swift: 'main.swift',
  csharp: 'Program.cs',
  go: 'main.go',
  java: 'Main.java',
  php: 'index.php',
  sql: 'query.sql',
  sh: 'commands.sh',
  bash: 'commands.sh',
  vue: 'App.vue',
  svelte: '+page.svelte',
});
/** The file a target's code goes in: the path its first comment names, else one for the language. @param {{ code: string; lang: string }} t */
export function codeFile(t) {
  const m = /^\s*(?:\/\/|#|--|<!--)\s*([\w@.[\]/+-]+\.[a-z]{1,6})\b/.exec(t.code);
  return m ? m[1] : (EXT[t.lang] ?? `main.${t.lang}`);
}

/**
 * The output panel: Files, Env and Commands tabs, copy and copy-all. Files show each file with its
 * name; everything is highlighted.
 * @param {{ files: { name: string; text: string; lang: string }[]; env: { name: string; text: string } | null; commands: { label: string; text: string; lang: string }[] }} out
 */
function outputPanel(out) {
  /** @type {[string, string][]} */
  const tabs = [
    ['files', 'Files'],
    ['env', 'Env'],
    ['commands', 'Commands'],
  ];
  let current = 'files';
  const body = h('div', { class: 'out-body' });
  const textOf = (/** @type {string} */ tab) =>
    tab === 'files'
      ? out.files.map((f) => `// ${f.name}\n${f.text}`).join('\n\n')
      : tab === 'env'
        ? (out.env?.text ?? '')
        : out.commands.map((c) => c.text).join('\n');
  const all = [
    out.commands.map((c) => c.text).join('\n'),
    out.env ? `# ${out.env.name}\n${out.env.text}` : '',
    ...out.files.filter((f) => f.name !== out.env?.name).map((f) => `// ${f.name}\n${f.text}`),
  ]
    .filter(Boolean)
    .join('\n\n');
  /** @param {string} name @param {string} text @param {string} lang */
  const file = (name, text, lang) =>
    h(
      'div',
      { class: 'code-block out-file', 'data-file': name },
      h(
        'div',
        { class: 'row-between' },
        h('code', { class: 'file-name' }, name),
        h(
          'button',
          { type: 'button', class: 'ghost small', onclick: () => copy(text), 'aria-label': `Copy ${name}` },
          icon('copy'),
          ' Copy',
        ),
      ),
      highlight(text, lang),
    );
  const draw = () => {
    for (const b of bar.querySelectorAll('[role=tab]')) {
      const on = b.getAttribute('data-tab') === current;
      b.setAttribute('aria-selected', String(on));
      b.setAttribute('tabindex', on ? '0' : '-1');
    }
    replace(
      body,
      current === 'files'
        ? out.files.map((f) => file(f.name, f.text, f.lang))
        : current === 'env'
          ? out.env
            ? [
                file(out.env.name, out.env.text, 'env'),
                h(
                  'p',
                  { class: 'fine muted' },
                  'Commit a copy without values (',
                  h('code', null, '.env.example'),
                  '); keep the real file out of git and in your platform’s secret settings.',
                ),
              ]
            : h('p', { class: 'muted' }, 'This setup needs no environment variables.')
          : out.commands.map((c) => file(c.label, c.text, c.lang)),
    );
  };
  const bar = h(
    'div',
    {
      class: 'segmented',
      role: 'tablist',
      'aria-label': 'Output',
      onkeydown: (/** @type {KeyboardEvent} */ e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        const i = tabs.findIndex(([id]) => id === current);
        current = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length][0];
        draw();
        /** @type {HTMLElement | null} */ (bar.querySelector(`[data-tab="${current}"]`))?.focus();
      },
    },
    tabs.map(([id, label]) =>
      h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'data-tab': id,
          onclick: () => {
            current = id;
            draw();
          },
        },
        label,
      ),
    ),
  );
  draw();
  const panel = h(
    'section',
    { class: 'card connect-out', 'aria-label': 'Generated setup' },
    h(
      'div',
      { class: 'row-between' },
      bar,
      h(
        'div',
        { class: 'row' },
        h('button', { type: 'button', class: 'secondary small', onclick: () => copy(textOf(current)) }, 'Copy tab'),
        h('button', { type: 'button', class: 'secondary small', onclick: () => copy(all) }, icon('copy'), ' Copy all'),
      ),
    ),
    body,
  );
  /** Open a tab from a step. @param {string} tab */
  const show = (tab) => {
    current = tab;
    draw();
    panel.scrollIntoView({ block: 'nearest' });
  };
  return { panel, show };
}

/**
 * Check from the browser that the project answers with this key: /auth/v1/settings validates the
 * key and returns only public settings. Only when Studio and the API share an origin (the page's
 * Content-Security-Policy allows only that); otherwise the curl command does the same from a shell.
 * @param {any} c
 */
function verifyStep(c) {
  const out = h('div', { 'aria-live': 'polite' });
  const curl = `curl -s -o /dev/null -w "%{http_code}\\n" -H "apikey: $BAUTA_ANON_KEY" ${c.api_url}/auth/v1/settings   # 200: the key works`;
  let sameOrigin = false;
  try {
    sameOrigin = new URL(c.api_url).origin === location.origin;
  } catch {
    /* not a URL: show the command only */
  }
  const button = sameOrigin
    ? h(
        'button',
        {
          type: 'button',
          class: 'secondary small',
          onclick: async () => {
            replace(out, h('span', { class: 'muted' }, 'Checking…'));
            try {
              const r = await fetch(`${c.api_url}/auth/v1/settings`, { headers: { apikey: c.anon_key } });
              await r.text();
              replace(
                out,
                r.ok
                  ? h(
                      'span',
                      { class: 'badge good', 'data-verify': 'ok' },
                      `Connected: the project accepted the key (HTTP ${r.status})`,
                    )
                  : h(
                      'span',
                      { class: 'badge bad', 'data-verify': 'failed' },
                      `The project answered HTTP ${r.status}: check the key`,
                    ),
              );
            } catch (e) {
              replace(
                out,
                h(
                  'span',
                  { class: 'badge bad', 'data-verify': 'failed' },
                  `No answer: ${/** @type {Error} */ (e).message}`,
                ),
              );
            }
          },
        },
        'Test the connection',
      )
    : null;
  return h('div', null, button, out, h('p', { class: 'fine muted' }, 'From your machine:'), highlight(curl, 'sh'));
}

/** What to keep safe, for each kind of connection. @param {Kind} kind @param {any} c */
function securityList(kind, c) {
  const items =
    kind === 'direct' || kind === 'orm'
      ? [
          'Give each app its own database role with only the rights it needs; never use the postgres superuser in an app.',
          'Row level security applies only if that role is subject to it. The REST API applies it per signed-in user.',
          c.database?.ssl?.server
            ? 'Use sslmode=require (or verify-full with the CA) on every connection.'
            : 'TLS is off on this server: connect only over a private network.',
          'Keep the connection string, with its password, in a secret store, never in git.',
        ]
      : [
          'The public key identifies your project and is safe in client code. Row level security decides what each user may do, so turn it on for every table.',
          'Never ship the service key or a secret key in an app or a browser. Server code that must bypass row level security reads it from a secret store.',
          'Keep the environment file out of git; commit an example without values.',
        ];
  return h(
    'div',
    null,
    !(kind === 'direct' || kind === 'orm') && c.key_kind !== 'publishable'
      ? h(
          'p',
          { class: 'callout warn', 'data-part': 'key-kind' },
          c.key_kind === 'none'
            ? 'Legacy API keys are off and there is no publishable key: '
            : 'This uses the legacy anon key, which stops working when legacy keys are turned off. ',
          h('a', { href: '#/api' }, 'Create a publishable key'),
          ' and Connect uses it.',
        )
      : null,
    h(
      'ul',
      { class: 'checklist' },
      items.map((t) => h('li', null, t)),
    ),
  );
}

/** The database connection details and methods (Direct and ORM). @param {any} c */
function databaseCard(c) {
  return h(
    'section',
    { class: 'card' },
    h('h2', null, 'Database connection'),
    h(
      'dl',
      { class: 'kv' },
      h('dt', null, 'Host'),
      h('dd', null, `${c.database.host}:${c.database.port}`),
      h('dt', null, 'Database'),
      h('dd', null, c.database.name),
      h('dt', null, 'User'),
      h('dd', null, c.database.user),
      h('dt', null, 'SSL'),
      h(
        'dd',
        null,
        c.database.ssl.server
          ? h('span', { class: 'badge good' }, 'available: use sslmode=require (or verify-full with the CA)')
          : h('span', { class: 'badge warn' }, 'off on this server: only connect over a private network'),
      ),
      h('dt', null, 'PostgreSQL'),
      h('dd', null, `${c.database.version} · up to ${c.database.max_connections} connections`),
    ),
    c.database.reachable_hint ? h('p', { class: 'warn-text' }, c.database.reachable_hint) : null,
    connectionMethods(c.database),
    h(
      'p',
      { class: 'muted' },
      '[YOUR-PASSWORD] is the database role’s password. Studio never shows it; give each app its own role with only the rights it needs.',
    ),
  );
}

/** The same variables per environment (Framework and Server). @param {any} c */
function environmentsCard(c) {
  return h(
    'section',
    { class: 'card' },
    h('h2', null, 'Environments'),
    h(
      'p',
      { class: 'muted' },
      'The same variables, with each environment’s values. Commit an example file without values; keep real ones in your platform’s secret settings.',
    ),
    h(
      'div',
      { class: 'grid compact' },
      ['Local', 'Staging', 'Production'].map((name) =>
        block(
          name,
          name === 'Local'
            ? `# bauta start prints these\nBAUTA_URL=http://localhost:54321\nBAUTA_ANON_KEY=<from bauta status>`
            : `BAUTA_URL=${name === 'Production' ? c.api_url : '<your staging server URL>'}\nBAUTA_ANON_KEY=${name === 'Production' ? c.anon_key : '<staging anon key>'}`,
        ),
      ),
    ),
  );
}

/** MCP: tokens, client setup, and instructions for coding agents. @param {any} c */
function mcpTab(c) {
  const mcpTokenOut = h('div', { 'aria-live': 'polite' });
  const mcpTokenButton = h(
    'button',
    {
      class: 'secondary small',
      onclick: async () => {
        try {
          const t = await api.post('/admin/v1/tokens', {
            name: `mcp-agent-${new Date().toISOString().slice(0, 10)}`,
            scopes: ['project:read', 'sql:read', 'metrics:read', 'logs:read'],
            expires_in_days: 90,
          });
          replace(
            mcpTokenOut,
            block('Read-only MCP token (shown once; expires in 90 days)', `export BAUTA_MCP_TOKEN=${t.token}`),
          );
        } catch (e) {
          replace(
            mcpTokenOut,
            h(
              'p',
              { class: 'error-text' },
              /** @type {Error} */ (e).message,
              '. Ask an administrator, or create a token in Access.',
            ),
          );
        }
      },
    },
    'Create a read-only token',
  );
  return [
    h(
      'section',
      { class: 'card mcp-setup' },
      h('h2', null, 'AI agents (MCP)'),
      h(
        'p',
        { class: 'muted' },
        'Let coding agents (Claude Code, Cursor, VS Code...) read your schema, run read-only SQL, explain queries, read the advisor and logs, and generate types, through BautaBase’s MCP server. Each agent uses its own access token, and the server checks that token’s permissions on every call: an agent can do only what its token allows, and everything it does is in the audit log.',
      ),
      h(
        'ol',
        { class: 'connect-steps' },
        h(
          'li',
          null,
          h('strong', null, 'Create a token for the agent. '),
          'Read-only is recommended; database changes over MCP also need MCP_ALLOW_WRITES=true on the server and a token with sql:write. ',
          mcpTokenButton,
          mcpTokenOut,
        ),
        h(
          'li',
          null,
          h('strong', null, 'Put it in your environment: '),
          h('code', null, 'export BAUTA_MCP_TOKEN=stp_pat_…'),
          ' (never commit it).',
        ),
        h('li', null, h('strong', null, 'Add the server to your agent:'), mcpPicker(mcpConfigs(c.api_url))),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'AI coding assistants'),
      h(
        'p',
        { class: 'muted' },
        'Save this as AGENTS.md, CLAUDE.md or .cursorrules in your repository so coding agents use BautaBase safely: the public key only, row level security on every table, schema changes as migrations.',
      ),
      block('AGENTS.md', agentInstructions(c)),
    ),
  ];
}

export async function connectPage() {
  const c = await api.get('/admin/v1/connect');
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const asked = q.get('target') ?? '';
  // #/mcp is the MCP module's own address; #/connect?method=mcp opens the same tab.
  const askedKind = location.hash.startsWith('#/mcp') ? 'mcp' : KINDS.find(([id]) => id === q.get('method'))?.[0];
  /** @type {Kind} */
  const kind = askedKind ?? (TARGETS[asked] ? kindOf(asked) : 'framework');
  const spec = /** @type {typeof KINDS[number]} */ (KINDS.find(([id]) => id === kind));
  const current = TARGETS[asked] && kindOf(asked) === kind ? asked : spec[3];
  const link = (/** @type {Record<string, string>} */ p) => `#/connect?${new URLSearchParams(p)}`;

  // The integration centre's five ways in, as tabs: each says what it is for.
  const tabs = h(
    'nav',
    { class: 'connect-kinds', 'aria-label': 'How you connect' },
    KINDS.map(([id, label, what]) =>
      h(
        'a',
        {
          href: id === 'mcp' ? '#/mcp' : link({ method: id }),
          class: ['connect-kind', id === kind && 'active'],
          'aria-current': id === kind ? 'page' : undefined,
          'data-kind': id,
        },
        h('span', { class: 'connect-kind-icon' }, icon(KIND_ICONS[id])),
        h('span', { class: 'connect-kind-text' }, h('strong', null, label), h('span', null, what)),
      ),
    ),
  );
  const header = pageHeader(
    'Connect',
    null,
    'Connect an app, a server, a database tool or an AI agent to this project, step by step.',
  );
  if (kind === 'mcp') return h('div', { class: 'page connect' }, header, tabs, ...mcpTab(c));

  const t = TARGETS[current];
  const isDb = kind === 'direct' || kind === 'orm';
  const pmChoice = PMS.find((p) => p === q.get('pm')) ?? 'npm';
  const npmish = usesNpm(t.install);
  const install = npmish ? forPackageManager(t.install, pmChoice) : t.install;
  const dbUrl = c.database.pooler ? c.database.pooler.url : c.database.direct;
  const dbEnv = [`DATABASE_URL=${dbUrl}`, c.database.pooler ? `DIRECT_URL=${c.database.direct}` : null]
    .filter(Boolean)
    .join('\n');
  const envText = isDb ? (t.dbEnv ? t.dbEnv(dbUrl) : dbEnv) : t.env(c.api_url, c.anon_key);
  const envName = t.envFile || '.env';
  const verifyCmd = isDb
    ? `psql "$DATABASE_URL" -c "select version()"   # prints the server version: the connection works`
    : `curl -s -o /dev/null -w "%{http_code}\\n" -H "apikey: $BAUTA_ANON_KEY" ${c.api_url}/auth/v1/settings   # 200: the key works`;
  const out = outputPanel({
    files: [
      ...(envText ? [{ name: envName, text: envText, lang: 'env' }] : []),
      { name: codeFile(t), text: t.code, lang: t.lang },
    ],
    env: envText ? { name: envName, text: envText } : null,
    commands: [
      { label: 'Install', text: install, lang: 'sh' },
      { label: 'Check the connection', text: verifyCmd, lang: 'sh' },
    ],
  });

  const picker = h(
    'div',
    { class: 'chips', role: 'list' },
    Object.entries(TARGETS)
      .filter(([id]) => kindOf(id) === kind)
      .map(([id, x]) =>
        h(
          'a',
          {
            role: 'listitem',
            class: ['chip', id === current ? 'active' : ''],
            href: link({ method: kind, target: id, ...(q.get('pm') ? { pm: pmChoice } : {}) }),
            'aria-current': id === current ? 'page' : undefined,
          },
          x.label,
        ),
      ),
  );
  /** @param {string} label @param {string} tab */
  const open = (label, tab) =>
    h('button', { type: 'button', class: 'ghost small', onclick: () => out.show(tab) }, label);
  /** @param {number} n @param {string} title @param {...any} body */
  const step = (n, title, ...body) => h('li', { 'data-step': String(n) }, h('h3', null, title), ...body);
  const pick = { framework: 'framework', server: 'language or framework', direct: 'driver', orm: 'ORM' }[kind];

  const steps = h(
    'ol',
    { class: 'connect-steps' },
    step(1, 'How you connect', h('p', { class: 'muted' }, spec[2])),
    step(2, `Pick your ${pick}`, picker),
    step(
      3,
      'Package manager',
      npmish
        ? h(
            'div',
            { class: 'segmented', 'aria-label': 'Package manager' },
            PMS.map((p) =>
              h(
                'a',
                {
                  href: link({ method: kind, target: current, pm: p }),
                  'aria-current': p === pmChoice ? 'true' : undefined,
                },
                p,
              ),
            ),
          )
        : h('p', { class: 'muted' }, `${t.label} uses its own tooling; the install step shows it.`),
    ),
    step(
      4,
      'Install',
      h('p', { class: 'muted' }, 'One command, or a dependency for your project file. '),
      open('Show commands', 'commands'),
    ),
    step(
      5,
      'Configure the environment',
      envText
        ? h('p', { class: 'muted' }, 'Put these in ', h('code', null, envName), '. ', open('Show env', 'env'))
        : h('p', { class: 'muted' }, 'Nothing to set for this setup.'),
    ),
    step(
      6,
      'Add the code',
      h('p', { class: 'muted' }, 'Start from ', h('code', null, codeFile(t)), '. '),
      open('Show files', 'files'),
    ),
    step(7, 'Keep it secure', securityList(kind, c)),
    step(
      8,
      'Check it works',
      isDb
        ? h(
            'div',
            null,
            h('p', { class: 'muted' }, 'From a machine that can reach the database:'),
            highlight(verifyCmd, 'sh'),
          )
        : verifyStep(c),
    ),
  );
  const note = /** @type {{ note?: string }} */ (t).note;
  return h(
    'div',
    { class: 'page connect' },
    header,
    tabs,
    note ? h('p', { class: 'callout info', 'data-part': 'target-note' }, note) : null,
    h('div', { class: 'connect-flow' }, h('section', { class: 'card' }, h('h2', null, t.label), steps), out.panel),
    isDb ? databaseCard(c) : environmentsCard(c),
  );
}
