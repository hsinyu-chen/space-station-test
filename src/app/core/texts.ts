import { en } from './i18n/en';
import { zh } from './i18n/zh';

export type Language = 'en' | 'zh';

export const TEXTS: Record<Language, typeof en> = { en, zh };
