import type { AttendanceConfig } from '../../domain/attendance/types.js';
import { normalizeInput } from '../../utils/template.js';

export const MenuOption = {
  PARENTS: 'parents',
  ADULTS: 'adults',
  WELCOME: 'welcome',
  TEATIVO: 'teativo',
  IDENTIFICATION: 'card',
  FAQ: 'faq',
  HUMAN: 'human',
} as const;

export const NavigationOption = {
  MENU: 'nav:menu',
  HUMAN: 'nav:human',
} as const;

export type MenuOption = (typeof MenuOption)[keyof typeof MenuOption];

export const MENU_OPTIONS = [
  { id: MenuOption.PARENTS, number: '1', aliases: ['pais'] },
  { id: MenuOption.ADULTS, number: '2', aliases: ['adultos'] },
  { id: MenuOption.WELCOME, number: '3', aliases: ['acolhimento'] },
  { id: MenuOption.TEATIVO, number: '4', aliases: [] },
  { id: MenuOption.IDENTIFICATION, number: '5', aliases: ['carteirinha', 'identification'] },
  { id: MenuOption.FAQ, number: '6', aliases: ['duvidas'] },
  { id: MenuOption.HUMAN, number: '7', aliases: ['humano'] },
] as const;

export const PROFILE_OPTIONS = [
  {
    id: 'mother_or_father',
    number: '1',
    aliases: ['mae', 'pai', 'mae ou pai', 'mae/pai', 'mae e pai', 'pai ou mae'],
  },
  { id: 'family_member', number: '2', aliases: ['familiar'] },
  { id: 'autistic_adult', number: '3', aliases: ['autista adulto', 'adulto autista', 'autista'] },
] as const;

function resolveOption<Id extends string>(
  value: string,
  options: readonly { id: Id; number: string; aliases: readonly string[] }[],
  labels: Record<Id, string>,
): Id | undefined {
  return (
    options.find(({ id }) => id === value)?.id ??
    options.find(
      ({ id, number, aliases }) =>
        value === number || aliases.includes(value) || value === normalizeInput(labels[id]),
    )?.id
  );
}

export function parseMenuOption(input: string, config: AttendanceConfig): MenuOption | undefined {
  return resolveOption(
    normalizeInput(input.replace(/^menu:/, '')),
    MENU_OPTIONS,
    config.menuLabels,
  );
}

export function parseProfile(input: string, config: AttendanceConfig) {
  return resolveOption(
    normalizeInput(input.replace(/^profile:/, '')),
    PROFILE_OPTIONS,
    config.profileLabels,
  );
}
