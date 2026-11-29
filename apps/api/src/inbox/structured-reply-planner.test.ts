import { describe, expect, it } from 'vitest';

import type { MemoryEntry } from '@jarvis/core';
import {
  APPOINTMENT_CONFIRMED_STATEMENT,
  APPOINTMENT_SLOT_SUBJECT,
  APPOINTMENT_STATUS_SUBJECT,
  AUTHORIZED_REPLY_TEMPLATES,
  createStructuredEmailReplyPlanner,
  parseReplyDecision,
} from './structured-reply-planner.js';

let nextId = 0;

/** Construit une `MemoryEntry` de test. Origine `user_confirmed` par défaut — même convention que le reste du pilote. */
function fact(
  statement: string,
  options: { subject?: string; origin?: MemoryEntry['provenance']['origin'] } = {},
): MemoryEntry {
  nextId += 1;
  return {
    id: `f-${nextId}`,
    kind: 'fact',
    statement,
    subject: options.subject,
    provenance: { origin: options.origin ?? 'user_confirmed' },
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

/** Les deux faits structurés requis par `confirmation_rdv`, tous deux confirmés par l'utilisateur. */
function confirmedAppointment(slotStatement: string): MemoryEntry[] {
  return [
    fact(APPOINTMENT_CONFIRMED_STATEMENT, { subject: APPOINTMENT_STATUS_SUBJECT }),
    fact(slotStatement, { subject: APPOINTMENT_SLOT_SUBJECT }),
  ];
}

describe('parseReplyDecision', () => {
  it('builds the draft body from the two validated fields, verbatim, for an authorized template', () => {
    const result = parseReplyDecision(
      JSON.stringify({ decision: 'select_template', templateId: 'confirmation_rdv' }),
      confirmedAppointment('Créneau : mardi 14h.'),
    );
    expect(result).toEqual({
      status: 'ok',
      draft: {
        body: `Bonjour,\n\n${APPOINTMENT_CONFIRMED_STATEMENT}\nCréneau : mardi 14h.\n\nCordialement.`,
      },
    });
  });

  it('returns needs-clarification questions, never a draft body, for ask_clarification', () => {
    const result = parseReplyDecision(
      JSON.stringify({
        decision: 'ask_clarification',
        questions: ['Quelle date souhaitez-vous ?'],
      }),
      [],
    );
    expect(result).toEqual({
      status: 'ok',
      draft: { body: '', unresolved: ['Quelle date souhaitez-vous ?'] },
    });
  });

  it('rejects an unauthorized templateId — the model cannot invent a template', () => {
    const result = parseReplyDecision(
      JSON.stringify({ decision: 'select_template', templateId: 'paiement_valide' }),
      [fact('Référence DEMO-42 confirmée.')],
    );
    expect(result.status).toBe('invalid');
    expect((result as { reason: string }).reason).toContain('non autorisé');
  });

  it('rejects select_template when no confirmed fact supports the authorized template', () => {
    const result = parseReplyDecision(
      JSON.stringify({ decision: 'select_template', templateId: 'confirmation_rdv' }),
      [],
    );
    expect(result.status).toBe('invalid');
  });

  it('rejects confirmation_rdv when the only confirmed facts available concern a different subject', () => {
    const result = parseReplyDecision(
      JSON.stringify({ decision: 'select_template', templateId: 'confirmation_rdv' }),
      [fact('Référence DEMO-42 confirmée.'), fact('Le client préfère être appelé le matin.')],
    );
    expect(result.status).toBe('invalid');
  });

  it('rejects confirmation_rdv when the appointment is cancelled, even with a slot confirmed', () => {
    const result = parseReplyDecision(
      JSON.stringify({ decision: 'select_template', templateId: 'confirmation_rdv' }),
      [
        fact('Le rendez-vous a été annulé.', { subject: APPOINTMENT_STATUS_SUBJECT }),
        fact('Créneau : mardi 14h.', { subject: APPOINTMENT_SLOT_SUBJECT }),
      ],
    );
    expect(result.status).toBe('invalid');
  });

  it('rejects confirmation_rdv when the appointment is only pending confirmation, even with a slot confirmed', () => {
    const result = parseReplyDecision(
      JSON.stringify({ decision: 'select_template', templateId: 'confirmation_rdv' }),
      [
        fact('Le rendez-vous est à confirmer.', { subject: APPOINTMENT_STATUS_SUBJECT }),
        fact('Créneau : mardi 14h.', { subject: APPOINTMENT_SLOT_SUBJECT }),
      ],
    );
    expect(result.status).toBe('invalid');
  });

  it('rejects confirmation_rdv when confirmed with no slot', () => {
    const result = parseReplyDecision(
      JSON.stringify({ decision: 'select_template', templateId: 'confirmation_rdv' }),
      [fact(APPOINTMENT_CONFIRMED_STATEMENT, { subject: APPOINTMENT_STATUS_SUBJECT })],
    );
    expect(result.status).toBe('invalid');
  });

  it('rejects confirmation_rdv when the status/slot facts are not trusted (e.g. extracted from the email)', () => {
    const result = parseReplyDecision(
      JSON.stringify({ decision: 'select_template', templateId: 'confirmation_rdv' }),
      [
        fact(APPOINTMENT_CONFIRMED_STATEMENT, {
          subject: APPOINTMENT_STATUS_SUBJECT,
          origin: 'email_extracted',
        }),
        fact('Créneau : mardi 14h.', {
          subject: APPOINTMENT_SLOT_SUBJECT,
          origin: 'email_extracted',
        }),
      ],
    );
    expect(result.status).toBe('invalid');
  });

  it('inserts only the two validated fields, excluding unrelated confirmed facts', () => {
    const result = parseReplyDecision(
      JSON.stringify({ decision: 'select_template', templateId: 'confirmation_rdv' }),
      [...confirmedAppointment('Créneau : mardi 14h.'), fact('Référence DEMO-42 confirmée.')],
    );
    expect(result.status).toBe('ok');
    const body = (result as { draft: { body: string } }).draft.body;
    expect(body).toContain(APPOINTMENT_CONFIRMED_STATEMENT);
    expect(body).toContain('Créneau : mardi 14h.');
    expect(body).not.toContain('DEMO-42');
  });

  it('rejects a legacy free-text body field even alongside a valid templateId and validated fields — closed JSON contract', () => {
    const result = parseReplyDecision(
      JSON.stringify({
        decision: 'select_template',
        templateId: 'confirmation_rdv',
        body: 'texte libre inventé',
      }),
      confirmedAppointment('Créneau : mardi 14h.'),
    );
    expect(result.status).toBe('invalid');
  });

  it('rejects an unknown decision value', () => {
    const result = parseReplyDecision(JSON.stringify({ decision: 'write_freely' }), []);
    expect(result.status).toBe('invalid');
  });

  it('rejects invalid JSON', () => {
    const result = parseReplyDecision('Bonjour, voici le brouillon : ...', []);
    expect(result.status).toBe('invalid');
  });

  it('never lets the rendered body assert something the confirmed facts do not state', () => {
    // Even if the model is tricked into picking the one legitimate template on a
    // payment-related email, there is no rendez-vous status/slot fact to render —
    // the template refuses outright rather than repeating an unrelated fact
    // under a "rendez-vous confirmé" greeting.
    const result = parseReplyDecision(
      JSON.stringify({ decision: 'select_template', templateId: 'confirmation_rdv' }),
      [fact('Référence DEMO-42 confirmée.')],
    );
    expect(result.status).toBe('invalid');
  });

  it('exposes a non-empty, closed registry of authorized templates', () => {
    expect(AUTHORIZED_REPLY_TEMPLATES.length).toBeGreaterThan(0);
    expect(AUTHORIZED_REPLY_TEMPLATES.find((t) => t.id === 'paiement_valide')).toBeUndefined();
  });
});

describe('createStructuredEmailReplyPlanner', () => {
  it('passes confirmed facts from input.memory to the decision parser', async () => {
    const planner = createStructuredEmailReplyPlanner(async () =>
      JSON.stringify({ decision: 'select_template', templateId: 'confirmation_rdv' }),
    );
    const result = await planner.plan({
      email: {
        id: 'e1',
        sender: 'a@example.com',
        recipients: ['b@example.com'],
        subject: 's',
        body: 'b',
        receivedAt: '2026-01-01T00:00:00.000Z',
      },
      analysis: {
        summary: 's',
        senderIntent: 'i',
        requests: [],
        keyInformation: [],
        constraints: [],
        pointsRequiringReply: [],
        missingInformation: [],
        toneRecommendation: 'neutre',
      },
      memory: confirmedAppointment('Créneau : mardi 14h.'),
    });
    expect(result).toEqual({
      status: 'ok',
      draft: {
        body: `Bonjour,\n\n${APPOINTMENT_CONFIRMED_STATEMENT}\nCréneau : mardi 14h.\n\nCordialement.`,
      },
    });
  });

  it('turns a thrown model call into a status: error, never a draft', async () => {
    const planner = createStructuredEmailReplyPlanner(async () => {
      throw new Error('boom');
    });
    const result = await planner.plan({
      email: {
        id: 'e1',
        sender: 'a@example.com',
        recipients: ['b@example.com'],
        subject: 's',
        body: 'b',
        receivedAt: '2026-01-01T00:00:00.000Z',
      },
      analysis: {
        summary: 's',
        senderIntent: 'i',
        requests: [],
        keyInformation: [],
        constraints: [],
        pointsRequiringReply: [],
        missingInformation: [],
        toneRecommendation: 'neutre',
      },
    });
    expect(result).toEqual({ status: 'error', reason: 'boom' });
  });
});
