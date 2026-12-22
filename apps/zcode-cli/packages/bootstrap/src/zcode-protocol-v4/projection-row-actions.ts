import { type RowActions } from "@zcode/shared/zcode-protocol-v4";

// 以下声明必须在 ProductProjection 之前：类字段初始值与方法会用到它们，放在类之后时一旦模块
// 求值期就实例化（例如循环 import），会在声明前访问而抛 ReferenceError。
export type RowActionEntry = readonly [key: keyof RowActions, value: RowActions[keyof RowActions]];

/** 一个 action 开启时写入的键值（按写入顺序）；关闭时这些键全部删除。 */
export type RowActionGroup = readonly RowActionEntry[];

/** 一种行的全部 action 分组，与 nextRowActions 的开关参数按位置对应。 */
export type RowActionGroups = readonly [RowActionGroup] | readonly [RowActionGroup, RowActionGroup];

// 每种行的 action 只在这里定义：快速判等和慢路径写入读同一份分组，两者不会不一致。分组与组内键的
// 顺序就是写入顺序，决定 actions 的 JSON 键序，调整顺序会改变线上输出。
export const TURN_HEADER_ACTION_GROUPS: RowActionGroups = [[["canRewindFiles", true]]];

export const USER_INPUT_ACTION_GROUPS: RowActionGroups = [
  [
    ["canEdit", true],
    ["editDisposition", "rewind"],
  ],
];

/** 开关顺序：canRetry、canFork。 */
export const ASSISTANT_TEXT_ACTION_GROUPS: RowActionGroups = [
  [["canRetry", true]],
  [["canFork", true]],
];

export const ROW_ACTIONS_UNCHANGED = Symbol("rowActionsUnchanged");

/**
 * 按分组开关算出一行的新 actions；不变时返回 ROW_ACTIONS_UNCHANGED。
 *
 * 先做快速判等，只在能证明结果不变时直接返回（不分配对象）：
 * - 原来没有 actions：所有分组都关闭（慢路径得到空对象，归一为 undefined）。
 * - 原来有 actions：至少一个分组开启（结果非空），开启分组的键已存在且值相同（赋同值不改变键序），
 *   关闭分组的键不存在（delete 不改变对象）。
 * 其余情况（例如要删掉一个键，或原对象带空值键）走慢路径：与原实现相同的展开、按组 set/delete、
 * 空对象归一与 JSON 比较。
 */
export function nextRowActions(
  actions: RowActions | undefined,
  groups: RowActionGroups,
  firstOn: boolean,
  secondOn = false,
): RowActions | undefined | typeof ROW_ACTIONS_UNCHANGED {
  // 只有一个分组时忽略 secondOn，避免多传的开关影响判等。
  const anyOn = firstOn || (groups.length > 1 && secondOn);
  if (actions === undefined) {
    if (!anyOn) return ROW_ACTIONS_UNCHANGED;
  } else if (anyOn && groupsAlreadyApplied(actions, groups, firstOn, secondOn)) {
    return ROW_ACTIONS_UNCHANGED;
  }
  const next: Record<string, unknown> = { ...actions };
  for (let index = 0; index < groups.length; index += 1) {
    const on = index === 0 ? firstOn : secondOn;
    for (const [key, value] of groups[index]!) {
      if (on) next[key] = value;
      else delete next[key];
    }
  }
  const result = Object.keys(next).length > 0 ? (next as RowActions) : undefined;
  return JSON.stringify(result) === JSON.stringify(actions) ? ROW_ACTIONS_UNCHANGED : result;
}

export function groupsAlreadyApplied(
  actions: RowActions,
  groups: RowActionGroups,
  firstOn: boolean,
  secondOn: boolean,
): boolean {
  for (let index = 0; index < groups.length; index += 1) {
    const on = index === 0 ? firstOn : secondOn;
    for (const [key, value] of groups[index]!) {
      if (
        on ? !Object.hasOwn(actions, key) || actions[key] !== value : Object.hasOwn(actions, key)
      ) {
        return false;
      }
    }
  }
  return true;
}
