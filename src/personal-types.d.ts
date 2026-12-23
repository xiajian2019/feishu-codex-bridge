export type PersonalState = "open" | "waiting" | "later" | "done" | "info";
export type PersonalProvider = "gmail" | "qq" | "exmail" | "local";
export type RuleDraft = { sender: string; subject: string; except: string; label: string; archive: boolean };
export type PersonalRule = RuleDraft & { id: string; enabled: boolean; created: number };
export interface PersonalItem {
  id: string;
  account: string;
  state: PersonalState;
  title: string;
  sender: string;
  updated: number;
  category: string;
  summary: string;
  due: string;
  remind: number | null;
  note: string;
  label: string;
  revision: string;
  pending: boolean;
  messages: { id: string; subject: string; sender: string; at: number }[];
}
export interface PersonalAccount {
  id: string;
  provider: PersonalProvider;
  address: string;
  folders: string[];
  owner: boolean;
  grants: string[];
  paused: boolean;
  lastSync: number;
  error: string;
  memory: string;
  brief: string;
  citations: string[];
  rules: PersonalRule[];
  logs: { at: number; text: string; tokens?: number }[];
  model: string;
  home: string;
  remaining: number | null;
  auto: boolean;
  daily: number;
  reserve: number;
}
export interface PersonalView {
  accounts: PersonalAccount[];
  items: PersonalItem[];
  homes: { id: string; label: string }[];
  devices: { id: string; label: string }[];
  tasks: { id: string; title: string; project: string; state: string; updated: string }[];
}
export type PersonalAnswer = { answer: string; citations: string[]; draft?: RuleDraft };
export type PersonalPreview = { matches: string[]; conflicts: string[]; fingerprint: string };
