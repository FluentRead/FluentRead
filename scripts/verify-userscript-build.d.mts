import type {UserscriptSizeBudget, UserscriptSizeEvaluation} from './testing/userscript-size-budget.mjs';

export interface UserscriptBaselineUpdateResult {
    bytes: number;
    status: 'ok';
    updated: UserscriptSizeBudget;
}

export function verifyUserscriptBuild(
    argv?: string[],
): Promise<UserscriptSizeEvaluation | UserscriptBaselineUpdateResult>;
