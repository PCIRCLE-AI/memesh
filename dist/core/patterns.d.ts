import type { MemeshDatabase } from '../storage/sqlite.js';
type PatternTopic = {
    topic: string;
    count: number;
    memoryId: number;
};
export interface PatternsResult {
    workSchedule: {
        hourDistribution: Array<{
            hour: number;
            count: number;
        }>;
        dayDistribution: Array<{
            dayNum: number;
            count: number;
        }>;
    };
    focusAreas: Array<{
        type: string;
        count: number;
    }>;
    workflow: {
        commitsPerSession: number;
        totalSessions: number;
        totalCommits: number;
    };
    strengths: PatternTopic[];
    learningAreas: PatternTopic[];
}
export declare function computePatterns(db: MemeshDatabase, categories?: string[]): PatternsResult;
export {};
//# sourceMappingURL=patterns.d.ts.map