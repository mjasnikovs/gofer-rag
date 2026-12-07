import {afterEach, describe, expect, test} from 'bun:test'
import {expandQuery, generateAnswer, resetThinkingSwitchMemory} from '../src/ai/llm'
import {configure, resetConfiguration} from '../src/config'
import type {LlmCompletionRequest} from '../src/types'

const completion = (content: string): Response => Response.json({choices: [{message: {content}}]})

// What a reasoning model returns when the token budget ran out inside the
// scratchpad: content present but empty, the real text in reasoning_content.
const reasoningCompletion = (content: string, reasoning: string): Response =>
    Response.json({choices: [{message: {content, reasoning_content: reasoning}}]})

type ThinkingBody = {
    chat_template_kwargs?: {enable_thinking: boolean}
}

const unusedFetcher = (): Promise<Response> => Promise.reject(new Error('fetch must not be called'))

afterEach(() => {
    resetConfiguration()
    resetThinkingSwitchMemory()
})

describe('expandQuery', () => {
    test('returns a compliant Godot term list', async () => {
        const fetcher = () => Promise.resolve(completion('CharacterBody2D, move_and_slide, physics'))

        expect(await expandQuery('How do I move a player?', fetcher)).toBe('CharacterBody2D, move_and_slide, physics')
    })

    test('rejects prose and NONE replies', async () => {
        const prose = () => Promise.resolve(completion('This is a sentence. It is not a term list.'))
        expect(await expandQuery('question', prose)).toBe('')

        const none = () => Promise.resolve(completion('NONE'))
        expect(await expandQuery('question', none)).toBe('')
    })

    test('accepts a term list that a model closed with a full stop', async () => {
        const fetcher = () => Promise.resolve(completion('CharacterBody2D, move_and_slide, scene tree.'))

        expect(await expandQuery('question', fetcher)).toBe('CharacterBody2D, move_and_slide, scene tree.')
    })

    test('rejects a one-sentence refusal even though it has a comma', async () => {
        for (const reply of [
            'Sorry, this question is not about Godot',
            'This is about cooking, not Godot',
            'None, sorry',
            'Sorry,',
            'Unrelated, ,',
            "I'm sorry, but this question is not about Godot.",
            'Sorry, what do you mean?',
            'No, that is not a Godot topic!'
        ]) {
            const fetcher = () => Promise.resolve(completion(reply))
            expect(await expandQuery('question', fetcher)).toBe('')
        }
    })

    test('reads the terms from reasoning_content when content is empty', async () => {
        const fetcher = () => Promise.resolve(reasoningCompletion('', 'Tween, AnimationPlayer, Animation'))

        expect(await expandQuery('How do I animate a value?', fetcher)).toBe('Tween, AnimationPlayer, Animation')
    })

    test('prefers content over reasoning_content when both are present', async () => {
        const fetcher = () => Promise.resolve(reasoningCompletion('Tween, Animation', 'Let me think. Maybe Tween?'))

        expect(await expandQuery('question', fetcher)).toBe('Tween, Animation')
    })

    test('rejects a truncated scratchpad that is not a term list', async () => {
        const fetcher = () => Promise.resolve(reasoningCompletion('', 'We need terms. The user asks about'))

        expect(await expandQuery('question', fetcher)).toBe('')
    })

    test('requests a budget that covers reasoning tokens plus the answer', async () => {
        let body = ''
        const fetcher = (_input: string | URL | Request, init?: RequestInit) => {
            body = typeof init?.body === 'string' ? init.body : ''
            return Promise.resolve(completion('Tween, Animation'))
        }

        await expandQuery('question', fetcher)
        expect((JSON.parse(body) as {max_tokens: number}).max_tokens).toBeGreaterThanOrEqual(1500)
    })

    test('asks the server for no reasoning pass', async () => {
        let body = ''
        const fetcher = (_input: string | URL | Request, init?: RequestInit) => {
            body = typeof init?.body === 'string' ? init.body : ''
            return Promise.resolve(completion('Tween, Animation'))
        }

        await expandQuery('question', fetcher)
        expect((JSON.parse(body) as ThinkingBody).chat_template_kwargs).toEqual({enable_thinking: false})
    })

    test('retries once without the thinking switch when a strict server rejects it', async () => {
        const bodies: ThinkingBody[] = []
        const fetcher = (_input: string | URL | Request, init?: RequestInit) => {
            bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as ThinkingBody)
            if (bodies.length === 1) return Promise.resolve(new Response('unknown field', {status: 400}))
            return Promise.resolve(completion('Tween, Animation'))
        }

        expect(await expandQuery('question', fetcher)).toBe('Tween, Animation')
        expect(bodies).toHaveLength(2)
        expect(bodies[0]?.chat_template_kwargs).toBeDefined()
        expect(bodies[1]?.chat_template_kwargs).toBeUndefined()
    })

    test('retries on 422 too, and does not offer the switch to that server again', async () => {
        const bodies: ThinkingBody[] = []
        const fetcher = (_input: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as ThinkingBody
            bodies.push(body)
            if (body.chat_template_kwargs)
                return Promise.resolve(new Response('chat_template_kwargs: extra fields not permitted', {status: 422}))
            return Promise.resolve(completion('Tween, Animation'))
        }

        expect(await expandQuery('first', fetcher)).toBe('Tween, Animation')
        expect(await expandQuery('second', fetcher)).toBe('Tween, Animation')
        expect(bodies.map(body => body.chat_template_kwargs !== undefined)).toEqual([true, false, false])
    })

    test('remembers the refusal for that model only', async () => {
        const offered: boolean[] = []
        const fetcher = (_input: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as ThinkingBody & {model: string}
            offered.push(body.chat_template_kwargs !== undefined)
            if (body.model === 'strict' && body.chat_template_kwargs)
                return Promise.resolve(new Response('unknown field chat_template_kwargs', {status: 400}))
            return Promise.resolve(completion('Tween, Animation'))
        }

        configure({llmModel: 'strict'})
        await expandQuery('first', fetcher)
        configure({llmModel: 'llama'})
        await expandQuery('second', fetcher)
        configure({llmModel: 'strict'})
        await expandQuery('third', fetcher)
        expect(offered).toEqual([true, false, true, false])
    })

    test('does not remember a refusal that does not name the switch', async () => {
        const offered: boolean[] = []
        const fetcher = (_input: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as ThinkingBody
            offered.push(body.chat_template_kwargs !== undefined)
            // One transient upstream failure, on the very first request only.
            if (offered.length === 1) return Promise.resolve(new Response('upstream hiccup', {status: 400}))
            return Promise.resolve(completion('Tween, Animation'))
        }

        expect(await expandQuery('first', fetcher)).toBe('Tween, Animation')
        expect(await expandQuery('second', fetcher)).toBe('Tween, Animation')
        expect(offered).toEqual([true, false, true])
    })

    test('remembers a server that refuses three times running without saying why', async () => {
        const offered: boolean[] = []
        const fetcher = (_input: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as ThinkingBody
            offered.push(body.chat_template_kwargs !== undefined)
            if (body.chat_template_kwargs) return Promise.resolve(new Response('invalid_request', {status: 400}))
            return Promise.resolve(completion('Tween, Animation'))
        }

        for (const question of ['one', 'two', 'three', 'four']) await expandQuery(question, fetcher)
        expect(offered).toEqual([true, false, true, false, true, false, false])
    })

    test('keeps offering the switch when the retry fails too, since the field was not the cause', async () => {
        let calls = 0
        const fetcher = () => {
            calls++
            return Promise.resolve(new Response('bad request', {status: 400}))
        }

        expect(await expandQuery('first', fetcher)).toBe('')
        expect(await expandQuery('second', fetcher)).toBe('')
        expect(calls).toBe(4)
    })

    test('gives both attempts one shared deadline', async () => {
        const signals: (AbortSignal | null | undefined)[] = []
        const fetcher = (_input: string | URL | Request, init?: RequestInit) => {
            signals.push(init?.signal)
            if (signals.length === 1) return Promise.resolve(new Response('unknown field', {status: 400}))
            return Promise.resolve(completion('Tween, Animation'))
        }

        await expandQuery('question', fetcher)
        expect(signals).toHaveLength(2)
        expect(signals[0]).toBeDefined()
        expect(signals[1]).toBe(signals[0])
    })

    test('does not retry a failure that is not about the request body', async () => {
        let calls = 0
        const fetcher = () => {
            calls++
            return Promise.resolve(new Response('overloaded', {status: 503}))
        }

        expect(await expandQuery('question', fetcher)).toBe('')
        expect(calls).toBe(1)
    })

    test('accepts a single bare term, which is what a non-thinking model often sends', async () => {
        const terms = ['Tween', '@export', 'RandomNumberGenerator', 'move_and_slide', 'queue_free()', '_ready']
        for (const term of terms) {
            const fetcher = () => Promise.resolve(completion(term))
            expect(await expandQuery('question', fetcher)).toBe(term)
        }
    })

    test('rejects a bare reply that is not one identifier', async () => {
        for (const reply of [
            'NONE',
            'none',
            'NONE()',
            '@NONE',
            'Not sure',
            'Tween.',
            'I cannot help with that',
            'Input.is_key_pressed',
            'call()()'
        ]) {
            const fetcher = () => Promise.resolve(completion(reply))
            expect(await expandQuery('question', fetcher)).toBe('')
        }
    })

    test('falls back to unexpanded retrieval on request failure', async () => {
        const fetcher = () => Promise.reject<Response>(new Error('offline'))

        expect(await expandQuery('question', fetcher)).toBe('')
    })

    test('falls back to unexpanded retrieval when the request is aborted', async () => {
        const fetcher = () => Promise.reject<Response>(new DOMException('The operation timed out.', 'TimeoutError'))

        expect(await expandQuery('question', fetcher)).toBe('')
    })

    test('uses an injected complete instead of fetch, and supplies its own prompt', async () => {
        let seen: LlmCompletionRequest | undefined
        configure({
            complete: request => {
                seen = request
                return Promise.resolve('Tween, AnimationPlayer, Animation')
            }
        })

        expect(await expandQuery('How do I animate a value?', unusedFetcher)).toBe('Tween, AnimationPlayer, Animation')
        expect(seen?.system).toContain('Godot 4 engine expert')
        expect(seen?.user).toBe('How do I animate a value?')
        expect(seen?.maxTokens).toBeGreaterThanOrEqual(1500)
        expect(seen?.thinking).toBeFalse()
    })

    test('applies the term-list guard to an injected complete that answers in prose', async () => {
        configure({complete: () => Promise.resolve('This query is unrelated to Godot. Nothing applies here.')})

        expect(await expandQuery('question', unusedFetcher)).toBe('')
    })

    test('degrades to unexpanded retrieval when an injected complete throws', async () => {
        configure({complete: () => Promise.reject(new Error('host connection failed'))})

        expect(await expandQuery('question', unusedFetcher)).toBe('')
    })
})

describe('generateAnswer', () => {
    test('returns the assistant content and sends supplied context', async () => {
        let body = ''
        const fetcher = (_input: string | URL | Request, init?: RequestInit) => {
            body = typeof init?.body === 'string' ? init.body : ''
            return Promise.resolve(completion('Use Node. [Node]'))
        }

        expect(await generateAnswer('What is Node?', '[1] Node docs', fetcher)).toBe('Use Node. [Node]')
        expect(body).toContain('What is Node?')
        expect(body).toContain('[1] Node docs')
        // The answer is where reasoning earns its time; only expansion turns it off.
        expect((JSON.parse(body) as ThinkingBody).chat_template_kwargs).toBeUndefined()
    })

    test('reads the answer from reasoning_content when content is empty', async () => {
        const fetcher = () => Promise.resolve(reasoningCompletion('', 'Use Node. [Node]'))

        expect(await generateAnswer('What is Node?', '[1] Node docs', fetcher)).toBe('Use Node. [Node]')
    })

    test('throws with the response body on HTTP failure', async () => {
        const fetcher = () => Promise.resolve(new Response('server unavailable', {status: 503}))

        let error: unknown
        try {
            await generateAnswer('question', 'context', fetcher)
        } catch (caught) {
            error = caught
        }
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toContain('503 server unavailable')
    })

    test('uses an injected complete instead of fetch', async () => {
        let seen: LlmCompletionRequest | undefined
        configure({
            complete: request => {
                seen = request
                return Promise.resolve('Use Node. [Node]')
            }
        })

        expect(await generateAnswer('What is Node?', '[1] Node docs', unusedFetcher)).toBe('Use Node. [Node]')
        expect(seen?.system).toContain('Godot Engine documentation assistant')
        expect(seen?.user).toContain('[1] Node docs')
    })

    test('propagates an injected complete failure the way an unreachable server does', async () => {
        configure({complete: () => Promise.reject(new Error('host connection failed'))})

        let error: unknown
        try {
            await generateAnswer('question', 'context', unusedFetcher)
        } catch (caught) {
            error = caught
        }
        expect((error as Error).message).toBe('host connection failed')
    })
})
