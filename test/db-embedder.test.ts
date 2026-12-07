import {afterEach, describe, expect, test} from 'bun:test'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {configure, resetConfiguration} from '../src/config'
import {EmbedderMismatchError, corpusMentions, currentEmbedder, databaseInfo, recreateTable} from '../src/store/db'
import type {StoredChunk} from '../src/types'

const directories: string[] = []

async function database(width: number): Promise<string> {
    const databasePath = await mkdtemp(join(tmpdir(), 'gofer-db-test-'))
    directories.push(databasePath)
    configure({databasePath})
    const rows: StoredChunk[] = [0, 1].map(i => ({
        id: `${i}-0`,
        vector: Array.from({length: width}, (_, j) => (j === i ? 1 : 0)),
        text: `chunk ${i}`,
        chapter: 'Test',
        order: i
    }))
    await recreateTable(rows)
    return databasePath
}

afterEach(async () => {
    resetConfiguration()
    await Promise.all(directories.splice(0).map(directory => rm(directory, {recursive: true, force: true})))
})

describe('embedder stamp', () => {
    test('ingest stamps the database and an open accepts its own stamp', async () => {
        const databasePath = await database(currentEmbedder().dims)
        expect(JSON.parse(await readFile(join(databasePath, 'embedder.json'), 'utf8'))).toEqual(currentEmbedder())
        expect((await databaseInfo()).rows).toBe(2)
    })

    test('a database from another embedder is refused by name', async () => {
        const databasePath = await database(currentEmbedder().dims)
        await writeFile(
            join(databasePath, 'embedder.json'),
            JSON.stringify({...currentEmbedder(), model: 'onnx-community/Qwen3-Embedding-0.6B-ONNX'})
        )
        expect(databaseInfo()).rejects.toThrow(EmbedderMismatchError)
        expect(databaseInfo()).rejects.toThrow('Qwen3-Embedding-0.6B-ONNX')
    })

    test('a database without a stamp is refused', async () => {
        const databasePath = await database(currentEmbedder().dims)
        await rm(join(databasePath, 'embedder.json'))
        expect(databaseInfo()).rejects.toThrow('no readable embedder.json')
    })

    test('a stamp that is not an object is refused by name, not a TypeError', async () => {
        const databasePath = await database(currentEmbedder().dims)
        for (const content of ['null', '42', 'not json']) {
            await writeFile(join(databasePath, 'embedder.json'), content)
            expect(databaseInfo()).rejects.toThrow(EmbedderMismatchError)
        }
    })

    test('the package entry point exports the error so consumers can catch it', async () => {
        const entry = await import('../src/index')
        expect(entry.EmbedderMismatchError).toBe(EmbedderMismatchError)
    })

    test('a stamp that lies about the vector width is caught by the stored rows', async () => {
        await database(1024)
        expect(databaseInfo()).rejects.toThrow('Differs: vector width 1024 (stamp says 768)')
    })
})

// The one lookup that runs a real filter expression against the table, so it is
// tested against a real table and not a stub.
describe('corpusMentions', () => {
    async function corpus(texts: string[]): Promise<void> {
        const databasePath = await mkdtemp(join(tmpdir(), 'gofer-db-test-'))
        directories.push(databasePath)
        configure({databasePath})
        const width = currentEmbedder().dims
        await recreateTable(
            texts.map((text, i) => ({
                id: `${i}-0`,
                vector: Array.from({length: width}, (_, j) => (j === i ? 1 : 0)),
                text,
                chapter: 'Test',
                order: i
            }))
        )
    }

    test('finds an identifier that stands as a whole word', async () => {
        await corpus([
            'Call move_and_slide() every physics frame.',
            'Mark it with @export to show it.',
            '_ready runs once.'
        ])

        expect(await corpusMentions('move_and_slide')).toBeTrue()
        expect(await corpusMentions('@export')).toBeTrue()
        expect(await corpusMentions('_ready')).toBeTrue()
    })

    test('does not find an identifier that is only part of a longer one', async () => {
        await corpus(['Press JOY_BUTTON_A to jump.', 'Use @export_range for a slider.'])

        expect(await corpusMentions('N_A')).toBeFalse()
        expect(await corpusMentions('BUTTON_A')).toBeFalse()
        expect(await corpusMentions('@export')).toBeFalse()
        expect(await corpusMentions('JOY_BUTTON_A')).toBeTrue()
    })

    test('refuses anything that is not an identifier, without touching the table', async () => {
        await corpus(["it's a test"])

        expect(await corpusMentions("x' OR 1=1 --")).toBeFalse()
        expect(await corpusMentions('a.b')).toBeFalse()
        expect(await corpusMentions('')).toBeFalse()
    })
})
