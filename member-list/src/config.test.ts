import { describe, it, expect } from 'vitest';
import { validateConfig } from './config';
import sandbox from '../config/sandbox.json';

const clone = () => JSON.parse(JSON.stringify(sandbox)) as Record<string, any>;

describe('validateConfig', () => {
  it('accepts a null requests board', () => {
    expect(validateConfig({ ...clone(), requestsBoard: null }).requestsBoard).toBeNull();
  });

  it('refuses a column id that could break out of GraphQL text', () => {
    const raw = clone();
    raw.requestsBoard.columns.files = 'files") { id } x';
    expect(() => validateConfig(raw)).toThrow('requestsBoard.columns.files');
  });

  it('refuses status labels that repeat', () => {
    const raw = clone();
    raw.requestsBoard.statusLabels.ready = raw.requestsBoard.statusLabels.build;
    expect(() => validateConfig(raw)).toThrow('must all differ');
  });

  it('refuses no People boards, a repeated one, or one that is also the requests board', () => {
    expect(() => validateConfig({ ...clone(), peopleBoards: [] })).toThrow('at least one');
    const twice = clone();
    twice.peopleBoards = [twice.peopleBoards[0], twice.peopleBoards[0]];
    expect(() => validateConfig(twice)).toThrow('twice');
    const same = clone();
    same.requestsBoard.boardId = same.peopleBoards[0].boardId;
    expect(() => validateConfig(same)).toThrow('must not be a People board');
  });
});
