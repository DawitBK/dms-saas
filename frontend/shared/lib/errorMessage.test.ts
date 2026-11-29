import { describe, expect, it } from 'vitest';
import { ApiError } from './apiClient';
import { describeValidationDetails, getErrorMessage } from './errorMessage';

const validation = (fieldErrors: Record<string, string[]>, formErrors: string[] = []) =>
  new ApiError('Validation failed', { code: 'ERR-VALIDATION', status: 400, details: { fieldErrors, formErrors } });

describe('a validation failure tells the person what to fix', () => {
  it('names the field and the limit in a sentence, not just "Validation failed"', () => {
    const e = validation({ title: ['String must contain at most 255 character(s)'] });
    expect(getErrorMessage(e)).toBe('Title can be at most 255 characters.');
  });

  it('turns camelCase field names into words and reads several fields at once', () => {
    const e = validation({ firstName: ['Required'], documentTypeCode: ['String must contain at least 2 character(s)'], email: ['Invalid email'] });
    expect(getErrorMessage(e)).toBe('First name is required. Document type code must be at least 2 characters. Email is not a valid email address.');
  });

  it('keeps a message the backend wrote itself, with the field in front', () => {
    const e = validation({ reason: ['Say why this break is known and harmless (at least 20 characters)'] });
    expect(getErrorMessage(e)).toBe('Reason: Say why this break is known and harmless (at least 20 characters).');
  });

  it('reads zod 4 wording too (the backend moved from zod 3 to zod 4)', () => {
    expect(getErrorMessage(validation({ title: ['Too big: expected string to have <=255 characters'] }))).toBe('Title can be at most 255 characters.');
    expect(getErrorMessage(validation({ steps: ['Too small: expected array to have >=1 items'], name: ['Too big: expected array to have <=20 items'] }))).toBe('Steps must be at least 1 items. Name can be at most 20 items.');
    expect(getErrorMessage(validation({ firstName: ['Invalid input: expected string, received undefined'], departmentId: ['Invalid GUID'], status: ['Invalid option: expected one of "A"|"B"'] })))
      .toBe('First name is required. Department id is not a valid choice. Status must be one of the allowed options.');
  });

  it('includes form-level errors', () => {
    expect(getErrorMessage(validation({}, ['At least one field is required']))).toBe('At least one field is required');
  });

  it('falls back to the response message when there are no details, and to the fallback for a non-Error', () => {
    expect(getErrorMessage(new ApiError('Validation failed', { code: 'ERR-VALIDATION', status: 400 }))).toBe('Validation failed');
    expect(getErrorMessage('boom', 'Try again')).toBe('Try again');
    expect(describeValidationDetails(new Error('x'))).toBeUndefined();
  });

  it('is unchanged for every other kind of failure (a duplicate code keeps its own message)', () => {
    expect(getErrorMessage(new ApiError('That code already exists', { code: 'ERR-DEPT-CODE-EXISTS', status: 409 }))).toBe('That code already exists');
  });
});
