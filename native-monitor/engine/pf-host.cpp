// pf-host: Ping Floyd's native guitar engine, a helper process that Electron's main.js runs (desktop only).
// It opens an audio interface (ASIO on Windows, CoreAudio on macOS) and runs the guitar input through a rack of
// hosted VST3 plug-ins in the driver callback: PRE effects -> the amp (TONE3000's plug-in, which the user installs;
// optional; on macOS its AU if there's no VST3) -> POST effects. It plays the result on an output pair of the
// interface when monitoring is on (hearing yourself at the driver's latency), mixes a backing track in after the rack,
// and sends both to the call: the track there is delayed by the round trip (driver in + out + plug-ins), so friends
// hear it in time with what you played to it. It is a console of up to 16 such strips (each an input or a stereo pair
// of the one interface, with its own rack and fader); until told otherwise, one.
//
// Protocol (one JSON object per line):
//   stdin   commands  {"id": 1, "cmd": "open", ...}; closing stdin quits cleanly
//   stderr  replies   {"id": 1, "ok": true, ...} / {"id": 1, "ok": false, "error": "..."}
//           events    {"event": "ready" | "stats" | "levels" | "editor" | "closed" | "error" | "track", ...}
//   stdout  PCM only: two stereo call buses, 16-bit 48 kHz interleaved as b0L b0R b1L b1R (always 4 channels), 10 ms
//           chunks of 480 frames. Bus 0 (the instrument bus) = its send strips + the delayed track; bus 1 (the voice bus) =
//           its send strips only. Each pair is renderer/app-audio.js's format once split.
// Commands: list; open {type, device, output?, rate, buffer} (every channel); route {inputs: [i] | [i, i+1], outputs: [o, o+1]};
//   close; load {path?} (the amp); amp {on}; add {side: "pre" | "post", index, file, uid}; remove {slot}; move {slot, side,
//   index}; bypass {slot, on}; rack; editor {slot?, show}; getState {slot?}; setState {slot?, state}; monitor {on, guitar?};
//   track {load?: path, play?, seek?: s, loop?, volume?: 0-1, unload?}; stats; quit. Slot 0 (or none) is the amp.
// The console: strips {list: [{id, inputs: [i] | [i, j], bus?: 0 | 1}]} (1-16; a surviving id keeps its rack and mix); mix {strip?,
//   gain?: dB up to 18, pan?: -1..1, mute?, solo?, send?, monitor?}. The rack commands and route's inputs take strip? (an id;
//   none: the first). Until the first strips command there is one strip, "main", and monitor {on, guitar?} also sets its
//   monitor (as before strips); after it, monitor {on} is the master switch. The call = the send strips post-fader + the
//   delayed track (bus 1: its send strips alone); the monitor = the monitor strips (the soloed ones while any is) + track +
//   click. "levels" (20x a second): {strips: {<id>: {peak, rms}}, bus: {call: {peak}, voice: {peak}, monitor: {peak}}},
//   post-fader dBFS (a bus peak before the clamp: above 0 is clipping), once a strips command came.
// A second input device (aux {type, device}; aux {off: true}; close closes it too), e.g. the built-in mic beside the
//   interface: input-only, at 48 kHz if it can, else at its own rate (a Windows mic set to 44.1 kHz), its channels numbered
//   after the main device's (an input >= mainInputs is aux channel input - mainInputs), resampled (cubic) and
//   drift-corrected into the main clock. open, aux and deviceInfo answer inputNames (main, then "<aux>: <channel>"),
//   mainInputs, aux (its name or null), auxRate (its rate in Hz or null) and auxLatencySamples (its input latency + the
//   resampler's FIFO, at 48 kHz); stats has aux {underruns, overruns, fill, ratio, rate} (fill in its frames, ratio its
//   frames per 48 kHz frame). A take of an aux strip is placed by that path (+ main output latency) instead of the main
//   input latency. Type "null": 2 channels, 330 Hz and 440 Hz + what the null device's output 1 plays (a mic in the
//   room), on its own clock 0.1% fast; a device name ending "44.1" runs at 44.1 kHz.
// A mic alone (open without output, a type listing inputs and outputs apart, no output of its name): the type's default
//   output opens output-only as the main device (mainInputs 0) and the mic as the aux (aux {off} leaves it; close closes
//   both). On Windows Audio an open device whose mix isn't 48 kHz is refused if it has inputs, else open answers warning.
// The jam room (positions in 48 kHz samples): jam.load {tracks: [{gain?, pan?, mute?, solo?, stereo?, clips: [{file, start,
//   in?, length?}]}]}; jam.play; jam.stop; jam.seek {pos}; jam.loop {start, end} (none: off); jam.mix {track, gain?, pan?,
//   mute?, solo?, stereo?}; jam.arm {takes: [{strip?, file: .wav | .flac, dry?: file}] (or file, dry? for the
//   first strip), adjust?: ±48000 samples of extra compensation} (a take per strip, all from the same sample; new files only;
//   none or file null: disarm); jam.record {on}; jam.tempo {bpm?:
//   20-300, beats?: 1-12, click?, level?: 0-1, countIn?: 0-2 bars}; jam.state. Each answers the state (with tempo), but
//   jam.compile {parts: [{file: .flac | .wav at 48 kHz, in, length}] (1-32), out: a new .flac} writes the parts back to back
//   as one 24-bit stereo FLAC (mono parts on both sides) on a thread, via <name>.part.flac renamed when complete (never
//   overwrites; a failure leaves no file), and answers when done {file, lanes: [{in, length}]} (each part's place); events
//   "jam" (4x a second) and "take.done" {file, latencySamples, dropped, underruns, passes: [{in, start, length}], dry?: {file,
//   latencySamples, passes}, takes: [{strip, file, latencySamples, passes, dry?}]} (the first take's fields at the top): each
//   take as clips (one, or one per loop pass), placed by the round trip (and its strip's plug-ins', for a processed take). The metronome's click is on the monitor outputs only.
// pf-host --scan [--skip <file>]...: lists the VST3 effects in the standard folders as JSON lines on stdout
//   ({"scanning": file}, then {"plugin": {...}} per effect, then {"done": true}) and quits. main.js runs it as its own
//   process with a timeout, so a plug-in that crashes or hangs while scanned never takes down the engine or the call.
// Device type "null" has no audio I/O: an internal clock, 4 inputs and 4 outputs (tests, CI). Inputs 1-2 are quiet test
// tones (110 and 220 Hz); inputs 3-4 are outputs 1-2 coming back after the reported round trip (in + out latency, one
// buffer each), like a player playing along exactly in time to what they hear.
// Licence: AGPLv3 (see ../LICENSE.md): JUCE under its AGPLv3 option, the ASIO SDK under GPLv3.
#define _CRT_SECURE_NO_WARNINGS // _open for NUL below
#include <JuceHeader.h>
#include <cstdio>
#include <iostream>
#include <map>
#include <thread>

#if JUCE_WINDOWS
 #include <fcntl.h>
 #include <io.h>
 #define pf_dup _dup
 #define pf_dup2 _dup2
 #define pf_fdopen _fdopen
#else
 #include <fcntl.h>
 #include <unistd.h>
 #define pf_dup dup
 #define pf_dup2 dup2
 #define pf_fdopen fdopen
#endif

using namespace juce;

static void emit (const var& v) { std::fprintf (stderr, "%s\n", JSON::toString (v, true).toRawUTF8()); std::fflush (stderr); }

static var object (std::initializer_list<std::pair<const char*, var>> props)
{
    auto* o = new DynamicObject();
    for (auto& [k, v] : props) o->setProperty (k, v);
    return var (o);
}

// stdout carries data only: keep a private copy of it and point fd 1 at the null device, so a plug-in that prints
// can't corrupt it.
static FILE* privateStdout()
{
    const int fd = pf_dup (1);
#if JUCE_WINDOWS
    _setmode (fd, _O_BINARY);
    const int nul = _open ("NUL", _O_WRONLY);
#else
    const int nul = ::open ("/dev/null", O_WRONLY);
#endif
    if (nul >= 0) pf_dup2 (nul, 1);
    return pf_fdopen (fd, "wb");
}

// Where TONE3000's installer puts the plug-in (system-wide or per user): its VST3, else (macOS) its AU.
static File findPlugin()
{
    const auto dirs = VST3PluginFormat().getDefaultLocationsToSearch();
    for (int i = 0; i < dirs.getNumPaths(); ++i)
        if (auto f = dirs[i].getChildFile ("TONE3000.vst3"); f.exists()) return f;
#if JUCE_MAC
    for (auto* d : { "~/Library/Audio/Plug-Ins/Components", "/Library/Audio/Plug-Ins/Components" })
        if (auto f = File (String (d).replace ("~", File::getSpecialLocation (File::userHomeDirectory).getFullPathName()))
                         .getChildFile ("TONE3000.component"); f.exists())
            return f;
#endif
    return {};
}

// A hosted plug-in in the rack. Owned by App; the audio thread only sees the chain of pointers (Engine::chain).
struct Slot
{
    int id = 0;
    String uid, name;
    std::unique_ptr<AudioPluginInstance> plugin;
    std::atomic<bool> bypass { false };
};

// A fader of the console: one input (duplicated to stereo) or a stereo pair of the open interface through its own rack
// (PRE -> amp -> POST), then its fader. Owned by App; the audio thread sees the engine's list of pointers (Engine::strips).
struct Strip
{
    String id;
    // the rack (message thread)
    std::unique_ptr<Slot> amp; // slot 0
    std::vector<std::unique_ptr<Slot>> pre, post;
    bool ampOn = true;
    float db = 0; // the fader as set, for replies
    // the audio thread's view: the chain is swapped under the engine's lock, the rest are atomics
    std::vector<Slot*> chain;
    std::atomic<int> in0 { 0 }, in1 { -1 }, bus { 0 }; // bus: which call bus it's sent on (0 instrument, 1 voice)
    AudioBuffer<float> work { 2, 64 }, dry { 2, 64 }; // after the rack (pre-fader: what a take records); the raw input
    std::atomic<float> gain { 1 }, pan { 0 };
    std::atomic<bool> mute { false }, solo { false }, send { true }, monitor { false };
    float l = 1, r = 1, s = 1, m = 0; // the fader's sides, send and monitor in the last block: each ramps to its new value over a block
    std::atomic<float> peak { 0 }, sumSq { 0 }, cpuMax { 0 }; // post-fader meter and the rack's time, since the last read
    std::atomic<int> count { 0 };

    int latency() const { int n = 0; for (auto* p : chain) n += p->plugin->getLatencySamples(); return n; } // message thread, which alone writes the chain
    int inputChannels() const { return in1 >= 0 ? 2 : 1; }
};

// A second input device (the built-in mic, say) beside the interface, on its own clock: its callback fills a lock-free
// FIFO, and the engine's callback reads it through a cubic (Catmull-Rom) resampler whose ratio, its rate / 48000, is nudged
// (at most 0.1%) to hold the FIFO at its target, so the two clocks' drift never runs it dry or over. The FIFO, its block
// and latency are in its own frames. Owned by App; the engine sees a pointer.
struct Aux final : AudioIODeviceCallback
{
    static constexpr int RING = 1 << 15;
    static constexpr double MAX_DEV = 0.001;
    std::unique_ptr<AudioIODevice> device; // none: the null test device, fed by `clock`
    String name;
    StringArray names; // its channels
    int channels = 2, block = 64, inLatency = 64; // in its frames
    double rate = 48000, nominal = 1; // its rate, and its frames per 48 kHz frame
    AbstractFifo fifo { RING };
    AudioBuffer<float> ring;
    std::atomic<int> underruns { 0 }, overruns { 0 };
    std::atomic<float> fillNow { 0 }, ratioNow { 1 };
    std::thread clock;
    std::atomic<bool> running { true };

    ~Aux() override { if (device) device->stop(); running = false; if (clock.joinable()) clock.join(); }
    // the FIFO's fill it holds: two of its blocks of jitter, the engine's block, and a margin
    int target (int n) const { return 2 * block + (int) std::ceil (n * nominal) + 64; }

    // ----- the aux device's thread: overrun (the engine isn't reading): drop and count
    std::atomic<double> lastWrite { Time::getMillisecondCounterHiRes() }; // when the device last delivered (the App's timer watches it)
    bool silentSaid = false; // message thread
    void write (const float* const* in, int numIn, int n)
    {
        lastWrite = Time::getMillisecondCounterHiRes();
        if (fifo.getFreeSpace() < n) { ++overruns; return; }
        int s1, n1, s2, n2;
        fifo.prepareToWrite (n, s1, n1, s2, n2);
        for (int c = 0; c < channels; ++c)
        {
            const float* x = c < numIn ? in[c] : nullptr;
            if (x == nullptr) { ring.clear (c, s1, n1); if (n2 > 0) ring.clear (c, s2, n2); continue; }
            ring.copyFrom (c, s1, x, n1);
            if (n2 > 0) ring.copyFrom (c, s2, x + n1, n2);
        }
        fifo.finishedWrite (n1 + n2);
    }
    void audioDeviceIOCallbackWithContext (const float* const* in, int numIn, float* const* outs, int numOut, int n, const AudioIODeviceCallbackContext&) override
    {
        write (in, numIn, n);
        for (int c = 0; c < numOut; ++c) if (outs[c] != nullptr) FloatVectorOperations::clear (outs[c], n);
    }
    void audioDeviceAboutToStart (AudioIODevice*) override {}
    void audioDeviceStopped() override {}

    // ----- the engine's audio thread: n frames at the engine's clock into out (its channels: ours). Starts once the FIFO
    // holds its target; an underrun is silence and a new start (counted).
    void read (AudioBuffer<float>& out, int n)
    {
        const int tgt = target (n);
        int ready = fifo.getNumReady();
        if (! primed)
        {
            out.clear (0, n);
            if (ready < tgt) return;
            fifo.finishedRead (ready - tgt); // start exactly at the target: a ratio held at its limit couldn't bring an excess down
            primed = true; avg = tgt; integ = 0; pos = 0;
            return;
        }
        if (ready > tgt + RING / 4) { fifo.finishedRead (ready - tgt); ready = tgt; avg = tgt; ++overruns; } // the engine stopped a while: catch up
        avg += (ready - avg) * jmin (1.0, n / 4800.0); // ~100 ms: the blocks' jitter averaged out
        const double e = avg - tgt;
        integ = jlimit (-MAX_DEV, MAX_DEV, integ + 1e-10 * e * n); // PI: settles at the target, not beside it
        ratio = nominal * (1.0 + jlimit (-MAX_DEV, MAX_DEV, integ + 2e-5 * e));
        // the cubic reads a frame before and two after each position: the read point's first frame is that one before
        const int need = (int) (1 + pos + (n - 1) * ratio) + 3;
        if (ready < need) { out.clear (0, n); ++underruns; primed = false; return; }
        int s1, n1, s2, n2;
        fifo.prepareToRead (need, s1, n1, s2, n2);
        for (int c = 0; c < channels; ++c)
        {
            const auto* a = ring.getReadPointer (c);
            auto* o = out.getWritePointer (c);
            for (int i = 0; i < n; ++i)
            {
                const double x = 1 + pos + i * ratio;
                const int k = (int) x;
                const float f = (float) (x - k);
                const float y0 = a[(s1 + k - 1) & (RING - 1)], y1 = a[(s1 + k) & (RING - 1)], y2 = a[(s1 + k + 1) & (RING - 1)], y3 = a[(s1 + k + 2) & (RING - 1)];
                o[i] = y1 + 0.5f * f * (y2 - y0 + f * (2 * y0 - 5 * y1 + 4 * y2 - y3 + f * (3 * (y1 - y2) + y3 - y0)));
            }
        }
        const double end = pos + n * ratio;
        const int used = (int) end;
        pos = end - used;
        fifo.finishedRead (used);
        fillNow = (float) avg; ratioNow = (float) ratio;
    }

private:
    bool primed = false;
    double pos = 0, avg = 0, integ = 0, ratio = 1; // the engine's audio thread only
};

// ---------- the jam room: a multitrack player and a take recorder
// The timeline is tracks of clips, every position in 48 kHz samples: a clip plays its file from `in` for `length`
// samples at timeline `start`. A streaming thread reads every clip ahead of the playhead (decoding, and resampling other
// rates to 48 kHz) into one lock-free FIFO with a stereo pair per track; the audio thread only reads that FIFO and mixes
// it (gain, pan, mute, solo are atomics: no reload). Both follow the same playhead (and loop), so if the disk falls
// behind, the audio thread plays silence and later skips what it missed: the timeline never slips. Takes go from the
// callback to disk through JUCE's ThreadedWriter (its own lock-free FIFO and writer thread).
struct JamClip
{
    std::unique_ptr<AudioFormatReader> reader;
    std::unique_ptr<AudioFormatReaderSource> source; // only for files not at 48 kHz: read through the resampler
    std::unique_ptr<ResamplingAudioSource> resampler;
    int64 start = 0, in = 0, length = 0, next = -1; // timeline start, offset into the file, length; where the resampler is
};

struct JamTrack
{
    std::vector<std::unique_ptr<JamClip>> clips;
    std::atomic<float> gain { 1 }, pan { 0 };
    std::atomic<bool> mute { false }, solo { false }, stereo { true };
    float l = 1, r = 1; // the audio thread's gains in the last block (ramped to the new ones over a block)
};

class Jam final : private Thread
{
public:
    static constexpr int MAX_TRACKS = 16, RING = 1 << 16, CHUNK = 1024; // RING: ~1.4 s read ahead
    using Tracks = std::vector<std::unique_ptr<JamTrack>>;

    explicit Jam (CriticalSection& l) : Thread ("pf-jam"), audioLock (l)
    {
        for (int i = 0; i < CLICK; ++i) // the click: a decaying sine (1 ms), higher and louder on beat 1
        {
            const double e = std::exp (-i / 48.0), w = MathConstants<double>::twoPi * i / 48000.0;
            accent[i] = (float) (e * std::cos (2000 * w));
            tick[i] = (float) (0.6 * e * std::cos (1000 * w));
        }
        startThread (Thread::Priority::high);
        // shortcut: the take's disk writes share one high-priority thread; a polling writer with its own FIFO if dropouts show while recording
        writerThread.startThread (Thread::Priority::high);
    }
    ~Jam() override { for (auto& t : finishing) t.join(); stopThread (2000); } // a quit waits for the FLACs (a kill keeps the WAVs)

    // ----- message thread. Lock order: the stream lock (held by the streaming thread while it reads a chunk), then the
    // audio lock (the callback only try-locks it: a busy lock = one silent block).
    Tracks setTracks (Tracks t) // returns the old ones, to free after both threads let go of them
    {
        const ScopedLock s (streamLock);
        const ScopedLock a (audioLock);
        std::swap (tracks, t);
        playing = false;
        resetAt (countLeft > 0 ? countTo : playhead.load()); // during a count-in: the record point, not a pre-roll position
        return t;
    }
    void seek (int64 pos) { const ScopedLock s (streamLock); const ScopedLock a (audioLock); resetAt (pos); }
    void setLoop (int64 start, int64 end) { const ScopedLock s (streamLock); const ScopedLock a (audioLock); loopStart = start; loopEnd = end; resetAt (countLeft > 0 ? countTo : playhead.load()); }
    void play() { if (playing) return; cue(); playing = true; }
    // A take per strip: its processed stereo (after the rack, before the fader) to file, and optionally its raw input to dry.
    struct Arm { Strip* strip; File file, dry; };
    // adjust: signed samples added to the latency compensation (converters the driver doesn't count)
    String arm (const std::vector<Arm>& list, int adjust)
    {
        if (recording) return "recording";
        disarm();
        Array<File> paths;
        for (auto& a : list)
            for (auto& f : { a.file, a.dry })
                if (f != File())
                {
                    if (paths.contains (recPath (f))) return "each take needs its own file";
                    paths.add (recPath (f));
                    for (auto& g : { f, recPath (f) })
                        if (g.exists()) return g.getFullPathName() + " already exists"; // never overwrite (or later delete) someone's file
                }
        for (auto& a : list)
        {
            auto& t = takes.emplace_back();
            t.strip = a.strip;
            t.w = writer (a.file, 2);
            if (t.w == nullptr) { takes.pop_back(); disarm(); return "can't write " + a.file.getFullPathName() + " (.wav: 32-bit float, .flac: 24-bit)"; }
            t.file = a.file;
            if (a.dry != File())
            {
                t.dryW = writer (a.dry, a.strip->inputChannels());
                if (t.dryW == nullptr) { disarm(); return "can't write " + a.dry.getFullPathName(); }
                t.dryFile = a.dry;
            }
        }
        armAdjust = adjust;
        return {};
    }
    void disarm()
    {
        if (recording) return;
        for (auto& t : takes)
        {
            t.w = nullptr; t.dryW = nullptr;
            for (auto& f : { t.file, t.dryFile }) if (f != File()) recPath (f).deleteFile(); // armed, never recorded: the empty files we made
        }
        takes.clear();
    }
    bool armed (const Strip* s) const { for (auto& t : takes) if (t.strip == s) return true; return false; }
    // Starts recording now (and playing, from the playhead, if stopped). device: what a strip's input lags the playhead
    // by (driver in + out, or the aux path); a processed take also by its strip's plug-ins.
    String record (const std::function<int (const Strip&)>& device)
    {
        if (takes.empty()) return "arm a take first";
        if (recording) return {};
        if (! playing) cue();
        for (auto& t : takes) { const int d = device (*t.strip); t.latency = d + t.strip->latency() + armAdjust; t.dryLatency = d + armAdjust; }
        const ScopedLock a (audioLock);
        // the first recorded sample is the one played at the record point: after the count-in, else the next block
        recStart = countLeft > 0 ? countTo : playhead.load(); recorded = 0; dropped = 0; underrunsAtStart = underruns;
        playing = recording = true;
        return {};
    }
    // Stops recording (playing on) and closes the files; a thread then converts the FLAC takes and emits take.done (the
    // takes as clips for the timeline), so the command answers at once even with 16 takes. Nothing if not recording.
    void punchOut()
    {
        if (! recording) return;
        { const ScopedLock a (audioLock); recording = false; }
        for (auto& t : takes) { t.w = nullptr; t.dryW = nullptr; } // flush what's left and close the files
        const auto clip = [this] (const File& f, int64 latency)
        {
            // file sample k was recorded with the playhead at q(k) (recStart + k, wrapping at the loop's end) and answers
            // what was played `latency` samples earlier, q(k - latency): so each pass starts `latency` after its wrap in
            // the file. The first pass skips what lies before the timeline (or the loop, recording inside it).
            const bool looped = loopEnd > loopStart && recStart < loopEnd;
            const int64 len = loopEnd - loopStart, start = recStart - latency;
            const int64 in = jmax<int64> (0, (looped && recStart >= loopStart ? loopStart : 0) - start);
            Array<var> passes;
            const auto pass = [&] (int64 from, int64 at, int64 to)
            {
                if (from < 0) { at -= from; from = 0; } // a negative adjust: a pass can begin before the file
                if (to > from) passes.add (object ({ { "in", from }, { "start", at }, { "length", to - from } }));
            };
            int64 b = looped ? loopEnd - recStart + latency : recorded; // the first wrap, in the file
            pass (in, start + in, jmin (b, recorded));
            for (; b < recorded; b += len) pass (b, loopStart, jmin (b + len, recorded));
            if (passes.size() > 1 && (int64) passes.getLast()["length"] < 12000) passes.removeLast(); // a last pass under 0.25 s
            return object ({ { "file", f.getFullPathName() }, { "latencySamples", latency }, { "passes", passes } });
        };
        Array<var> list;
        std::vector<std::pair<var, File>> files; // each clip and its file, finished by the thread
        for (auto& t : takes)
        {
            auto c = clip (t.file, t.latency);
            c.getDynamicObject()->setProperty ("strip", t.strip->id);
            files.push_back ({ c, t.file });
            if (t.dryFile != File()) { auto d = clip (t.dryFile, t.dryLatency); c.getDynamicObject()->setProperty ("dry", d); files.push_back ({ d, t.dryFile }); }
            list.add (c);
        }
        takes.clear();
        // the first take's fields at the top (what a single take always said), every take in `takes`
        auto v = var (list[0].getDynamicObject()->clone().release());
        auto* o = v.getDynamicObject();
        o->removeProperty ("strip");
        o->setProperty ("event", "take.done");
        o->setProperty ("dropped", dropped.load()); // > 0: the disk fell behind and the takes have gaps (not in time after them)
        o->setProperty ("underruns", underruns - underrunsAtStart); // the timeline had gaps while recording (the takes are still in place)
        o->setProperty ("takes", list);
        finishing.emplace_back ([v, files]
        {
            for (auto& [c, f] : files) c.getDynamicObject()->setProperty ("file", finish (f).getFullPathName());
            v.getDynamicObject()->setProperty ("file", v["takes"][0]["file"]); // the top copy shares the first take's dry
            emit (v);
        });
    }
    void stop()
    {
        punchOut();
        playing = false;
        if (countLeft > 0) seek (countTo); // stopped during the count-in: back at the record point
    }

    bool loaded() const { return ! tracks.empty() || playing; }
    bool isRecording() const { return recording; }
    bool isArmed() const { return ! takes.empty(); }
    int numTracks() const { return (int) tracks.size(); }
    JamTrack* track (int i) { return i >= 0 && i < (int) tracks.size() ? tracks[(size_t) i].get() : nullptr; }
    var info()
    {
        return object ({ { "pos", playhead.load() }, { "playing", playing.load() }, { "recording", recording.load() }, { "armed", isArmed() },
                         { "tracks", numTracks() }, { "underruns", underruns.load() }, { "counting", countLeft > 0 },
                         { "loop", loopEnd > loopStart ? object ({ { "start", loopStart }, { "end", loopEnd } }) : var() },
                         { "tempo", object ({ { "bpm", bpm.load() }, { "beats", beats.load() }, { "click", click.load() },
                                              { "level", level.load() }, { "countIn", countIn.load() } }) } });
    }

    // The metronome: a beat grid from timeline sample 0, clicked on the monitor outputs only (App checks the ranges).
    std::atomic<double> bpm { 120 };
    std::atomic<int> beats { 4 }, countIn { 0 }; // countIn: bars before the record (or play) point, from a stop
    std::atomic<bool> click { false };
    std::atomic<float> level { 0.5f };

    // ----- audio thread, under the engine's lock
    // The timeline's next n samples, mixed and added into out (the track bus), and the metronome into click.
    void play (AudioBuffer<float>& out, float* clickOut, int n)
    {
        if (! playing) return;
        metronome (clickOut, n);
        if (! tracks.empty())
        {
            int s1, n1, s2, n2;
            if (owed > 0) // missed earlier (the disk was late): skip it, so the timeline stays in place
            {
                fifo.prepareToRead ((int) jmin<int64> (owed, fifo.getNumReady()), s1, n1, s2, n2);
                fifo.finishedRead (n1 + n2);
                owed -= n1 + n2;
            }
            fifo.prepareToRead (n, s1, n1, s2, n2);
            const int got = n1 + n2;
            if (got < n) { owed += n - got; ++underruns; }
            bool solo = false;
            for (auto& t : tracks) solo = solo || t->solo;
            auto* L = out.getWritePointer (0);
            auto* R = out.getWritePointer (1);
            for (size_t t = 0; t < tracks.size(); ++t)
            {
                auto& tr = *tracks[t];
                // pan: a balance (centre: unity on both sides); a mono track is (L + R) / 2 first
                const float g = tr.mute || (solo && ! tr.solo) ? 0.0f : tr.gain.load(), p = tr.pan, gl = g * jmin (1.0f, 1.0f - p), gr = g * jmin (1.0f, 1.0f + p);
                const bool mono = ! tr.stereo;
                const auto* a = ring.getReadPointer ((int) (2 * t));
                const auto* b = ring.getReadPointer ((int) (2 * t + 1));
                for (int i = 0; i < got; ++i)
                {
                    const int j = i < n1 ? s1 + i : s2 + i - n1;
                    const float f = (float) i / (float) n;
                    float x = a[j], y = b[j];
                    if (mono) x = y = 0.5f * (x + y);
                    L[i] += x * (tr.l + (gl - tr.l) * f);
                    R[i] += y * (tr.r + (gr - tr.r) * f);
                }
                tr.l = gl; tr.r = gr;
            }
            fifo.finishedRead (got);
        }
        const int64 p = playhead + n;
        playhead = loopEnd > loopStart && playhead < loopEnd && p >= loopEnd ? loopStart + (p - loopEnd) : p;
        countLeft = jmax<int64> (0, countLeft - n);
    }
    // Each sample's click from its timeline position (not a running count: exact across seeks and loop wraps). During a
    // count-in it clicks even with the click off.
    void metronome (float* c, int n)
    {
        const bool on = click;
        const int last = on ? n : (int) jmin<int64> (n, countLeft);
        const double spb = 2880000.0 / bpm; // samples per beat
        const int bar = beats;
        const float lv = level;
        const bool wraps = loopEnd > loopStart && playhead < loopEnd;
        const auto beat = [spb] (int64 k) { return (int64) std::llround ((double) k * spb); };
        for (int i = 0; i < last; ++i)
        {
            int64 q = playhead + i;
            if (wraps && q >= loopEnd) q = loopStart + (q - loopEnd);
            auto k = (int64) std::floor ((double) q / spb);
            if (beat (k) > q) --k; else if (beat (k + 1) <= q) ++k;
            const int64 age = q - beat (k);
            if (age < CLICK) c[i] += lv * (((k % bar) + bar) % bar == 0 ? accent : tick)[age];
        }
    }
    // The takes, while recording: each armed strip's processed stereo (pre-fader) and dry input, all from the same sample.
    void capture (int n)
    {
        if (! recording) return;
        const int skip = (int) jmin<int64> (n, countLeft); // still counting in: from the record point on
        if (skip == n) return;
        for (auto& t : takes)
        {
            const float* p[] = { t.strip->work.getReadPointer (0, skip), t.strip->work.getReadPointer (1, skip) };
            const float* d[] = { t.strip->dry.getReadPointer (0, skip), t.strip->dry.getReadPointer (1, skip) };
            if (! t.w->write (p, n - skip)) dropped += n - skip;
            if (t.dryW != nullptr && ! t.dryW->write (d, n - skip)) dropped += n - skip;
        }
        recorded += n - skip;
    }

private:
    void resetAt (int64 pos) { fifo.reset(); fill = playhead = pos; owed = 0; countLeft = 0; } // under both locks

    // From a stop: the count-in's bars before the playhead (the timeline is silent before 0), with the read-ahead filled
    // (up to 2 s): playing earlier would start with a gap
    void cue()
    {
        const int64 at = playhead;
        int64 pre = countIn > 0 ? std::llround (countIn * beats * 2880000.0 / bpm) : 0;
        if (loopEnd > loopStart && at >= loopEnd) pre = jmin (pre, at - loopEnd); // past the loop: a count-in never wraps
        seek (at - pre);
        for (int i = 0; i < 400 && ! tracks.empty() && fifo.getNumReady() < RING / 4; ++i) Thread::sleep (5);
        countLeft = pre; countTo = at;
    }

    // A take always records to a WAV, whose header is rewritten every second, so a crash keeps all but the last second
    // (FLAC can't be flushed): a .flac take records to <name>.flac.wav and is converted after punch-out.
    static File recPath (const File& f) { return f.hasFileExtension ("flac") ? f.getSiblingFile (f.getFileName() + ".wav") : f; }
    static std::unique_ptr<AudioFormatWriter> fileWriter (const File& f, int channels) // a new file (.wav: 32-bit float, .flac: 24-bit)
    {
        const bool flac = f.hasFileExtension ("flac");
        if (! (flac || f.hasFileExtension ("wav")) || f.exists()) return {};
        std::unique_ptr<OutputStream> os = std::make_unique<FileOutputStream> (f);
        if (static_cast<FileOutputStream&> (*os).failedToOpen()) return {};
        const auto opts = AudioFormatWriterOptions{}.withSampleRate (48000).withNumChannels (channels).withBitsPerSample (flac ? 24 : 32)
                              .withSampleFormat (flac ? AudioFormatWriterOptions::SampleFormat::integral : AudioFormatWriterOptions::SampleFormat::floatingPoint);
        auto w = flac ? FlacAudioFormat().createWriterFor (os, opts) : WavAudioFormat().createWriterFor (os, opts);
        if (w == nullptr) f.deleteFile(); // ours: just made
        return w;
    }
    std::unique_ptr<AudioFormatWriter::ThreadedWriter> writer (const File& f, int channels)
    {
        auto w = fileWriter (recPath (f), channels);
        if (w == nullptr) return {};
        auto t = std::make_unique<AudioFormatWriter::ThreadedWriter> (w.release(), writerThread, 2 * 48000); // 2 s of slack for the disk
        t->setFlushInterval (48000);
        return t;
    }
    // The finished take's file: a .flac take converted from its WAV (which then goes); the WAV if that fails. Converted
    // into <name>.part.flac and renamed when complete, so a kill mid-way leaves the WAV whole and no half FLAC at f.
    static File finish (const File& f)
    {
        const auto wav = recPath (f);
        if (wav == f) return f;
        const auto part = f.getSiblingFile (f.getFileNameWithoutExtension() + ".part.flac");
        {
            std::unique_ptr<AudioFormatReader> r (WavAudioFormat().createReaderFor (wav.createInputStream().release(), true));
            auto w = r ? fileWriter (part, (int) r->numChannels) : nullptr; // null if part exists: not ours, untouched
            if (w == nullptr) return wav;
            if (! w->writeFromAudioReader (*r, 0, -1)) { w = nullptr; part.deleteFile(); return wav; }
        } // the FLAC is complete once its writer is gone
        if (f.exists() || ! part.moveFileTo (f)) { part.deleteFile(); return wav; } // f appeared meanwhile: not ours, untouched
        wav.deleteFile();
        return f;
    }
    // jam.compile: parts of takes back to back into a new 24-bit stereo FLAC (a kept take whose lanes are its parts), on
    // a thread like a take's conversion, answering `id` when done. Into <name>.part.flac, renamed when complete, as finish.
public:
    struct Part { std::unique_ptr<AudioFormatReader> r; int64 in, length; };
    void compile (std::vector<Part> parts, const File& out, const var& id)
    {
        finishing.emplace_back ([parts = std::move (parts), out, id]
        {
            const auto part = out.getSiblingFile (out.getFileNameWithoutExtension() + ".part.flac");
            const auto fail = [&] { emit (object ({ { "id", id }, { "ok", false }, { "error", "can't write " + out.getFileName() } })); };
            Array<var> lanes;
            {
                auto w = fileWriter (part, 2);
                if (w == nullptr) return fail(); // part exists: not ours, untouched
                AudioBuffer<float> buf (2, 16384);
                int* ch[] = { reinterpret_cast<int*> (buf.getWritePointer (0)), reinterpret_cast<int*> (buf.getWritePointer (1)), nullptr };
                int64 at = 0;
                for (auto& p : parts)
                {
                    for (int64 k = 0; k < p.length; k += 16384)
                    {
                        const int n = (int) jmin<int64> (16384, p.length - k);
                        // the samples as stored (a FLAC part's ints exactly); a mono part on both sides
                        if (! p.r->read (ch, 2, p.in + k, n, true)
                            || ! (p.r->usesFloatingPointData ? w->writeFromFloatArrays (reinterpret_cast<float**> (ch), 2, n) : w->write ((const int**) ch, n)))
                        { w = nullptr; part.deleteFile(); return fail(); }
                    }
                    lanes.add (object ({ { "in", at }, { "length", p.length } }));
                    at += p.length;
                }
            } // the FLAC is complete once its writer is gone
            if (out.exists() || ! part.moveFileTo (out)) { part.deleteFile(); return fail(); } // out appeared meanwhile: not ours, untouched
            emit (object ({ { "id", id }, { "ok", true }, { "file", out.getFullPathName() }, { "lanes", lanes } }));
        });
    }
private:

    // ----- the streaming thread: the next chunk of every track into the FIFO, in the playhead's order (loop included)
    void run() override
    {
        AudioBuffer<float> mix (2 * MAX_TRACKS, CHUNK), tmp (2, CHUNK);
        while (! threadShouldExit())
        {
            {
                const ScopedLock s (streamLock);
                if (! tracks.empty() && fifo.getFreeSpace() >= CHUNK) { render (mix, tmp); continue; }
            }
            wait (5);
        }
    }
    void render (AudioBuffer<float>& mix, AudioBuffer<float>& tmp)
    {
        const int nt = (int) tracks.size();
        const int64 pos = fill;
        const int len = loopEnd > loopStart && pos < loopEnd ? (int) jmin<int64> (CHUNK, loopEnd - pos) : CHUNK;
        mix.clear();
        for (int t = 0; t < nt; ++t)
            for (auto& c : tracks[(size_t) t]->clips)
            {
                const int64 a = jmax (pos, c->start), b = jmin (pos + len, c->start + c->length);
                if (a >= b) continue;
                const int k = (int) (b - a);
                if (c->resampler == nullptr) c->reader->read (&tmp, 0, k, c->in + a - c->start, true, true); // a mono file on both sides
                else
                {
                    if (c->next != a)
                    {
                        c->source->setNextReadPosition ((int64) std::llround ((double) (c->in + a - c->start) * c->reader->sampleRate / 48000.0));
                        c->resampler->flushBuffers();
                    }
                    AudioSourceChannelInfo info (&tmp, 0, k);
                    c->resampler->getNextAudioBlock (info);
                    c->next = b;
                }
                for (int ch = 0; ch < 2; ++ch) mix.addFrom (2 * t + ch, (int) (a - pos), tmp, ch, 0, k);
            }
        int s1, n1, s2, n2;
        fifo.prepareToWrite (len, s1, n1, s2, n2);
        for (int ch = 0; ch < 2 * nt; ++ch)
        {
            ring.copyFrom (ch, s1, mix, ch, 0, n1);
            if (n2 > 0) ring.copyFrom (ch, s2, mix, ch, n1, n2);
        }
        fifo.finishedWrite (n1 + n2);
        fill = pos + len == loopEnd && loopEnd > loopStart ? loopStart : pos + len;
    }

    CriticalSection& audioLock;
    CriticalSection streamLock;
    Tracks tracks;
    AbstractFifo fifo { RING };
    AudioBuffer<float> ring { 2 * MAX_TRACKS, RING };
    int64 fill = 0, owed = 0, loopStart = 0, loopEnd = 0;
    std::atomic<int64> playhead { 0 }, countLeft { 0 }; // countLeft: samples of count-in still to play
    int64 countTo = 0; // where the count-in ends (the record point)
    static constexpr int CLICK = 240; // 5 ms
    float accent[CLICK], tick[CLICK];
    std::atomic<bool> playing { false }, recording { false };
    std::atomic<int> underruns { 0 }, dropped { 0 };
    int underrunsAtStart = 0;
    int64 recStart = 0, recorded = 0;
    int armAdjust = 0;
    TimeSliceThread writerThread { "pf-take" }; // before the writers: they flush into it as they go
    struct Take
    {
        Strip* strip = nullptr; // App refuses to remove an armed strip
        std::unique_ptr<AudioFormatWriter::ThreadedWriter> w, dryW;
        File file, dryFile;
        int64 latency = 0, dryLatency = 0;
    };
    std::vector<Take> takes; // changed on the message thread only while not recording; the audio thread reads it only while recording
    std::vector<std::thread> finishing; // punch-outs converting and reporting; shortcut: joined only at quit, a few KB per take
};

class Engine final : public AudioIODeviceCallback, private Thread
{
public:
    explicit Engine (FILE* pcmOut) : Thread ("pf-feed"), out (pcmOut) { startThread (Thread::Priority::high); readAhead.startThread (Thread::Priority::high); }
    ~Engine() override { stopClock(); transport.setSource (nullptr); stopThread (2000); }

    // A new chain (built and prepared on the message thread) goes on air under the lock; the audio thread skips one
    // block if it's busy. The old vector is freed by the caller, off the audio thread.
    void setChain (Strip& st, std::vector<Slot*> c)
    {
        int ch = 2;
        for (auto* s : c) ch = jmax (ch, s->plugin->getTotalNumInputChannels(), s->plugin->getTotalNumOutputChannels());
        const ScopedLock sl (lock);
        std::swap (st.chain, c);
        if (ch > st.work.getNumChannels()) st.work.setSize (ch, jmax (block, 1), true, false, true);
    }
    // The console's strips, in order (at least one). A new strip is sized here first, before the audio thread sees it;
    // removed ones are freed by the caller after this returns.
    void setStrips (std::vector<Strip*> list)
    {
        for (auto* s : list)
            if (std::find (strips.begin(), strips.end(), s) == strips.end()) // new: not on air yet
            {
                s->work.setSize (2, jmax (block, 64));
                s->dry.setSize (2, jmax (block, 64));
            }
        const ScopedLock sl (lock);
        std::swap (strips, list);
    }
    // Prepares a plug-in for the running device, before it goes into the chain (message thread).
    void prepareSlot (Slot& s)
    {
        s.plugin->enableAllBuses();
        // (no setRateAndBufferSizeDetails first: JUCE's VST3 prepareToPlay then thinks it already runs at that size and skips)
        s.plugin->prepareToPlay (rate, jmax (block, 64));
    }
    // The output pair that plays the monitor (the strips with monitor on, the backing track and the metronome).
    void setOutput (int o0) { out0 = o0; }
    // The aux device (or none), read each block into auxBuf; its channels follow the main device's mainIns inputs.
    void setAux (Aux* a)
    {
        const ScopedLock sl (lock); // sized here: the callback skips a block rather than wait
        aux = a;
        if (a != nullptr) auxBuf.setSize (a->channels, jmax (block, 64));
    }
    std::atomic<int> mainIns { 0 };

    // Monitoring, the master switch: off (exact silence on every output) or on. Unity: no gain stage between the rack
    // and your ears but each strip's fader.
    void setMonitor (bool on) { monTarget = on ? 1.0f : 0.0f; }
    void setDeviceLatency (int samples) { deviceLatency = samples; } // the driver's input + output latency
    int getDeviceLatency() const { return deviceLatency; }
    int trackDelay() const { return trackDelayNow; }
    std::atomic<float> callPeak { 0 }, voicePeak { 0 }, monPeak { 0 }; // the buses' peaks before the clamp since the last levels

    void prepare (double r, int b)
    {
        const ScopedLock sl (lock);
        rate = r; block = b;
        for (auto* s : strips)
        {
            s->work.setSize (jmax (2, s->work.getNumChannels()), b);
            s->dry.setSize (2, b);
            for (auto* p : s->chain) prepareSlot (*p);
        }
        trackBuf.setSize (2, b);
        callBus.setSize (2, b);
        voiceBus.setSize (2, b);
        auxBuf.setSize (auxBuf.getNumChannels(), b);
        monBus.setSize (2, b);
        clickBuf.setSize (1, b);
        transport.prepareToPlay (b, r);
        trackRing.clear();
        last = 0;
        mon = 0; // a reopened device starts silent: no first block ramping down from the old monitor gain
    }
    void release()
    {
        const ScopedLock sl (lock);
        for (auto* s : strips) for (auto* p : s->chain) p->plugin->releaseResources();
        transport.releaseResources();
    }

    void audioDeviceAboutToStart (AudioIODevice* d) override { prepare (d->getCurrentSampleRate(), d->getCurrentBufferSizeSamples()); }
    void audioDeviceStopped() override { release(); }
    void audioDeviceError (const String& message) override
    {
        MessageManager::callAsync ([message] { emit (object ({ { "event", "error" }, { "message", "device: " + message } })); });
    }

    void audioDeviceIOCallbackWithContext (const float* const* in, int numIn, float* const* outs, int numOut, int n,
                                           const AudioIODeviceCallbackContext&) override
    {
        const ScopedNoDenormals noDenormals; // the driver's thread may not flush them: a decaying tail would spike the CPU
        const auto t0 = Time::getHighResolutionTicks();
        const ScopedTryLock sl (lock);
        bool fits = sl.isLocked() && n <= trackBuf.getNumSamples() && n <= callBus.getNumSamples() && n <= voiceBus.getNumSamples()
                 && n <= monBus.getNumSamples() && n <= clickBuf.getNumSamples() && (aux == nullptr || n <= auxBuf.getNumSamples());
        for (auto* s : strips) fits = fits && n <= s->work.getNumSamples() && n <= s->dry.getNumSamples();
        if (! fits) // a chain swap, or a block bigger than prepared: never allocate here
        {
            for (int c = 0; c < numOut; ++c) if (outs[c] != nullptr) FloatVectorOperations::clear (outs[c], n);
            return;
        }
        if (last) { const auto gap = Time::highResolutionTicksToSeconds (t0 - last) * 1000.0; gapMax = jmax (gapMax, gap); }
        last = t0;

        // a plug-in's (or a float track file's) NaN or Inf never reaches the headphones (a float driver takes it raw) or
        // the call: jlimit lets NaN through
        const auto finite = [n] (AudioBuffer<float>& b)
        {
            for (int c = 0; c < 2; ++c)
                for (auto* x = b.getWritePointer (c), * e = x + n; x < e; ++x) *x = std::isfinite (*x) ? jlimit (-1.0f, 1.0f, *x) : 0.0f;
        };
        callBus.clear (0, n);
        voiceBus.clear (0, n);
        monBus.clear (0, n);
        if (aux != nullptr) aux->read (auxBuf, n);
        const int mi = mainIns;
        const auto input = [&] (int i) -> const float* // a main input, or an aux channel after them
        {
            if (i < 0) return nullptr;
            if (i < mi) return i < numIn ? in[i] : nullptr;
            return aux != nullptr && i - mi < auxBuf.getNumChannels() ? auxBuf.getReadPointer (i - mi) : nullptr;
        };
        bool solo = false;
        for (auto* s : strips) solo = solo || s->solo;
        int pl = 0; // the most plug-in latency of any strip (sent or not: toggling Send never moves the track)
        for (auto* s : strips)
        {
            const auto s0 = Time::getHighResolutionTicks();
            // The strip's input: one channel duplicated to stereo, or a stereo pair kept stereo, into its first plug-in.
            AudioBuffer<float> buf (s->work.getArrayOfWritePointers(), s->work.getNumChannels(), n);
            buf.clear();
            const auto* l = input (s->in0);
            const auto* r = s->in1 >= 0 && input (s->in1) != nullptr ? input (s->in1) : l;
            if (l != nullptr) buf.copyFrom (0, 0, l, n);
            if (r != nullptr) buf.copyFrom (1, 0, r, n);
            inPeak = jmax (inPeak.load(), buf.getMagnitude (0, n));
            for (int c = 0; c < 2; ++c) s->dry.copyFrom (c, 0, buf, c, 0, n); // for a dry take

            int lat = 0;
            for (auto* slot : s->chain) // PRE -> amp -> POST
            {
                auto& p = *slot->plugin;
                AudioBuffer<float> view (s->work.getArrayOfWritePointers(), jmax (2, p.getTotalNumInputChannels(), p.getTotalNumOutputChannels()), n);
                if (slot->bypass) p.processBlockBypassed (view, midi); else p.processBlock (view, midi);
                midi.clear();
                if (p.getTotalNumOutputChannels() == 1) buf.copyFrom (1, 0, buf, 0, 0, n); // a mono plug-in: both sides
                lat += p.getLatencySamples();
            }
            finite (buf); // work now holds what a take records: after the rack, before the fader

            // The fader (gain, mute, pan as a balance: centre is unity on both sides), then into the call and the
            // monitor; each gain ramps to its new value over the block (no clicks). Solo picks what the monitor plays.
            const float g = s->mute ? 0.0f : s->gain.load(), p = s->pan;
            const float side[] = { g * jmin (1.0f, 1.0f - p), g * jmin (1.0f, 1.0f + p) }, was[] = { s->l, s->r };
            const float st = s->send ? 1.0f : 0.0f, mt = (solo ? s->solo.load() : s->monitor.load()) ? 1.0f : 0.0f;
            float pk = 0, sq = 0;
            for (int c = 0; c < 2; ++c)
            {
                const auto* x = buf.getReadPointer (c);
                auto* cb = (s->bus == 1 ? voiceBus : callBus).getWritePointer (c);
                auto* mb = monBus.getWritePointer (c);
                for (int i = 0; i < n; ++i)
                {
                    const float f = (float) i / (float) n, y = x[i] * (was[c] + (side[c] - was[c]) * f);
                    pk = jmax (pk, std::abs (y));
                    sq += y * y;
                    cb[i] += y * (s->s + (st - s->s) * f);
                    mb[i] += y * (s->m + (mt - s->m) * f);
                }
            }
            s->l = side[0]; s->r = side[1]; s->s = st; s->m = mt;
            s->peak = jmax (s->peak.load(), pk);
            s->sumSq = s->sumSq + sq; // the meter reader may reset between these: one block lost from a meter, harmless
            s->count = s->count + 2 * n;
            pl = jmax (pl, lat);
            s->cpuMax = jmax (s->cpuMax.load(), (float) (Time::highResolutionTicksToSeconds (Time::getHighResolutionTicks() - s0) * 1000.0));
        }
        jam.capture (n); // the takes: what each armed strip's rack made (and its dry input), all from the same sample

        // The backing track, after the rack, at its own volume (transport.setGain); resampled to the device rate.
        AudioSourceChannelInfo info (&trackBuf, 0, n);
        transport.getNextAudioBlock (info);
        clickBuf.clear (0, n);
        jam.play (trackBuf, clickBuf.getWritePointer (0), n); // the jam timeline on the track bus: monitored, and delayed for the call, like the track
        finite (trackBuf);

        // Hearing yourself: the monitored strips and the track (and the metronome, only here: never the call or a take)
        // on the chosen output pair, under the master switch, ramped over one block. Every other output is silent.
        const float m0 = mon, m1 = monTarget;
        float mp = 0, cp = 0; // the monitor's and the call's peaks before the clamp (above 1: clipping)
        const int o0 = out0;
        for (int c = 0; c < numOut; ++c)
        {
            if (outs[c] == nullptr) continue;
            const int side = c - o0;
            if (side != 0 && side != 1) { FloatVectorOperations::clear (outs[c], n); continue; }
            const auto* g = monBus.getReadPointer (side);
            const auto* t = trackBuf.getReadPointer (side);
            const auto* k = clickBuf.getReadPointer (0);
            for (int i = 0; i < n; ++i)
            {
                const float f = (float) i / (float) n;
                const float v = (g[i] + t[i] + k[i]) * (m0 + (m1 - m0) * f);
                mp = jmax (mp, std::abs (v));
                outs[c][i] = jlimit (-1.0f, 1.0f, v);
            }
            if (c < (int) outPeaks.size()) outPeaks[(size_t) c] = jmax (outPeaks[(size_t) c].load(), FloatVectorOperations::findMaximum (outs[c], n), -FloatVectorOperations::findMinimum (outs[c], n));
        }
        mon = m1;
        monPeak = jmax (monPeak.load(), mp);

        // The call: the strips sent + the track. You hear the track after the output latency, and what you play to it
        // comes back after the input latency and the plug-ins': the track waits that long here, so both reach friends as
        // you played. shortcut: one delay for the track (the slowest rack), none per strip; PDC per strip if a faster
        // rack audibly leads
        const int d = jlimit (0, MAX_DELAY, deviceLatency.load() + pl);
        trackDelayNow = d;
        auto& buf = callBus;
        for (int c = 0; c < 2; ++c)
        {
            auto* ring = trackRing.getWritePointer (c);
            const auto* t = trackBuf.getReadPointer (c);
            auto* o = buf.getWritePointer (c);
            for (int i = 0; i < n; ++i)
            {
                ring[(tw + i) & TRACK_MASK] = t[i];
                const float v = o[i] + ring[(tw + i - d) & TRACK_MASK];
                cp = jmax (cp, std::abs (v));
                o[i] = jlimit (-1.0f, 1.0f, v);
            }
        }
        tw = (tw + n) & TRACK_MASK;
        callPeak = jmax (callPeak.load(), cp);
        outPeak = jmax (outPeak.load(), buf.getMagnitude (0, 0, n));
        // the voice bus: its strips alone (the track rides the instrument bus), clamped the same
        float vp = 0;
        for (int c = 0; c < 2; ++c)
            for (auto* x = voiceBus.getWritePointer (c), * e = x + n; x < e; ++x) { vp = jmax (vp, std::abs (*x)); *x = jlimit (-1.0f, 1.0f, *x); }
        voicePeak = jmax (voicePeak.load(), vp);
        push (buf, voiceBus, n);
        ++callbacks;
        const double ms = Time::highResolutionTicksToSeconds (Time::getHighResolutionTicks() - t0) * 1000.0;
        workMax = jmax (workMax, ms); workSum += ms;
    }

    // Stats since the last call, then reset.
    var take()
    {
        const int cb = callbacks.exchange (0);
        Array<var> peaks;
        for (auto& p : outPeaks) peaks.add (p.exchange (0));
        auto v = object ({ { "callbacks", cb }, { "gapMaxMs", gapMax }, { "processAvgMs", cb ? workSum / cb : 0.0 },
                           { "processMaxMs", workMax }, { "inPeak", inPeak.exchange (0) }, { "outPeak", outPeak.exchange (0) },
                           { "outPeaks", peaks }, { "feedDropped", dropped.exchange (0) } });
        gapMax = workSum = workMax = 0;
        return v;
    }

    // The null device: an internal clock calling the callback with 4 inputs (2 test tones, then outputs 1-2 back after
    // two blocks: its reported in + out latency) and 4 outputs. Catches up in bursts after each sleep (Windows sleeps
    // in ~1-16 ms steps); the call's 20 ms buffer evens that out.
    void startClock (double r, int b)
    {
        stopClock();
        prepare (r, b);
        clockRunning = true;
        clock = std::thread ([this, r, b]
        {
            AudioBuffer<float> ins (NULL_CH, b), io (NULL_CH, b), lag1 (2, b), lag2 (2, b);
            lag1.clear(); lag2.clear();
            double phase = 0;
            const auto start = Time::getMillisecondCounterHiRes();
            int64 done = 0;
            airStart = start; airBlock = b; airDone = 0;
            while (clockRunning)
            {
                const auto due = (int64) ((Time::getMillisecondCounterHiRes() - start) * r / 1000.0);
                for (int k = 0; done + b <= due && k < 100; ++k, done += b)
                {
                    const auto toAir = [&] { for (int i = 0; i < b; ++i) air[(size_t) ((done + i) & (AIR - 1))] = io.getSample (0, i); airDone = done + b; };
                    for (int c = 0; c < 2; ++c)
                    {
                        for (int i = 0; i < b; ++i) ins.setSample (c, i, 0.05f * (float) std::sin ((phase + i) * MathConstants<double>::twoPi * 110.0 * (c + 1) / r));
                        ins.copyFrom (c + 2, 0, lag2, c, 0, b);
                    }
                    phase = std::fmod (phase + b, r); // every tone is a whole number of Hz: periodic over 1 s
                    io.clear();
                    audioDeviceIOCallbackWithContext (ins.getArrayOfReadPointers(), NULL_CH, io.getArrayOfWritePointers(), NULL_CH, b, {});
                    toAir();
                    std::swap (lag1, lag2);
                    for (int c = 0; c < 2; ++c) lag1.copyFrom (c, 0, io, c, 0, b);
                }
                if (done + b <= due) done = due; // fell more than 100 blocks behind (a stalled machine): skip ahead
                Thread::sleep (1);
            }
            release();
        });
    }
    void stopClock() { clockRunning = false; if (clock.joinable()) clock.join(); airDone = -1; }

    // The null device's output 1 as a mic in the room hears it at wall time ms (Time::getMillisecondCounterHiRes): what
    // a callback played, one block (its output latency) later. For the null aux device's clock thread: waits (a few ms)
    // for the main clock to get there.
    float heard (double ms, const std::atomic<bool>& running)
    {
        const double j = (ms - airStart) * 48.0 - airBlock;
        if (airDone < 0 || j < 0) return 0;
        for (int w = 0; airDone <= (int64) j + 1; ++w) if (w > 50 || ! running || airDone < 0) return 0; else Thread::sleep (1);
        const auto k = (int64) j;
        if (k + AIR <= airDone) return 0;
        const float f = (float) (j - (double) k);
        return air[(size_t) (k & (AIR - 1))] * (1.0f - f) + air[(size_t) ((k + 1) & (AIR - 1))] * f;
    }

    static constexpr int NULL_CH = 4;
    AudioTransportSource transport; // the backing track (App sets its source)
    // reads the track file ahead of the audio thread. High priority: it decodes each chunk under a lock the audio thread
    // also takes (BufferingAudioSource), so it must not be preempted holding it.
    // shortcut: a slow disk read under that lock still stalls one callback; a lock-free reader if dropouts show with a track
    TimeSliceThread readAhead { "pf-track" };

private:
    // RT side of the feed: both buses' stereo, interleaved as 4 channels, into a lock-free FIFO; the feed thread converts
    // and writes stdout.
    void push (const AudioBuffer<float>& a, const AudioBuffer<float>& b, int n)
    {
        int s1, n1, s2, n2;
        if (fifo.getFreeSpace() < n) { dropped += n; return; } // Electron isn't reading: drop, never block
        fifo.prepareToWrite (n, s1, n1, s2, n2);
        const auto put = [&] (int at, int from, int count)
        {
            for (int i = 0; i < count; ++i)
            {
                auto* f = &ring[(size_t) (4 * (at + i))];
                f[0] = a.getSample (0, from + i); f[1] = a.getSample (1, from + i); f[2] = b.getSample (0, from + i); f[3] = b.getSample (1, from + i);
            }
        };
        put (s1, 0, n1);
        put (s2, n1, n2);
        fifo.finishedWrite (n1 + n2);
    }

    void run() override
    {
        std::vector<int16_t> pcm (4 * CHUNK);
        while (! threadShouldExit())
        {
            if (fifo.getNumReady() < CHUNK) { wait (1); continue; }
            int s1, n1, s2, n2;
            fifo.prepareToRead (CHUNK, s1, n1, s2, n2);
            auto conv = [] (float v) { return (int16_t) jlimit (-32768.0f, 32767.0f, v * 32768.0f); };
            for (int i = 0; i < 4 * n1; ++i) pcm[(size_t) i] = conv (ring[(size_t) (4 * s1 + i)]);
            for (int i = 0; i < 4 * n2; ++i) pcm[(size_t) (4 * n1 + i)] = conv (ring[(size_t) (4 * s2 + i)]);
            fifo.finishedRead (n1 + n2);
            if (std::fwrite (pcm.data(), 2, pcm.size(), out) != pcm.size() || std::fflush (out) != 0)
            {
                MessageManager::callAsync ([] { JUCEApplication::quit(); }); // Electron is gone
                return;
            }
        }
    }

    static constexpr int CHUNK = 480; // 10 ms at 48 kHz, as loopback-capture sends for Add app
    static constexpr int RING = 48000; // 1 s of 4-channel frames
    FILE* out;
    AbstractFifo fifo { RING };
    std::vector<float> ring = std::vector<float> (4 * RING);
    Aux* aux = nullptr; // swapped under the lock
    AudioBuffer<float> auxBuf { 2, 64 };
    // what the null device's output 1 played, for the null aux device's mic (heard): by main sample index
    static constexpr int AIR = 1 << 15;
    std::vector<float> air = std::vector<float> (AIR);
    std::atomic<int64> airDone { -1 };
    std::atomic<double> airStart { 0 };
    std::atomic<int> airBlock { 64 };
    std::atomic<int> dropped { 0 };

    CriticalSection lock;
    std::vector<Strip*> strips; // swapped under the lock
    std::atomic<int> out0 { 0 };
    std::atomic<bool> clockRunning { false };
    std::atomic<float> monTarget { 0 };
    float mon = 0;
    // the track's delay line for the call: up to 200 ms
    static constexpr int MAX_DELAY = 9600, TRACK_MASK = 16383;
    AudioBuffer<float> trackRing { 2, TRACK_MASK + 1 };
    int tw = 0;
    std::atomic<int> deviceLatency { 0 }, trackDelayNow { 0 };
    std::thread clock;
    AudioBuffer<float> trackBuf { 2, 64 }, callBus { 2, 64 }, voiceBus { 2, 64 }, monBus { 2, 64 }, clickBuf { 1, 64 };
    MidiBuffer midi;
    double rate = 48000;
    int block = 0;
    int64 last = 0;
    std::atomic<int> callbacks { 0 };
    double gapMax = 0, workSum = 0, workMax = 0;
    std::atomic<float> inPeak { 0 }, outPeak { 0 };
    std::array<std::atomic<float>, 16> outPeaks {};

public:
    Jam jam { lock }; // after the lock it uses
};

class EditorWindow final : public DocumentWindow
{
public:
    EditorWindow (const String& name, AudioProcessorEditor* e, std::function<void()> onClose)
        : DocumentWindow (name + " - Ping Floyd", Colours::black, DocumentWindow::closeButton | DocumentWindow::minimiseButton),
          closed (std::move (onClose))
    {
        setUsingNativeTitleBar (true);
        setAlwaysOnTop (true); // above the app, which is where the player is looking
        setContentOwned (e, true);
        setResizable (e->isResizable(), false);
        centreWithSize (getWidth(), getHeight());
    }
    void closeButtonPressed() override { setVisible (false); closed(); }

private:
    std::function<void()> closed;
};

class App final : public JUCEApplication, private Timer, private ChangeListener
{
public:
    const String getApplicationName() override { return "pf-host"; }
    const String getApplicationVersion() override { return "0.3.0"; }
    bool moreThanOneInstanceAllowed() override { return true; }

    void initialise (const String&) override
    {
        auto* out = privateStdout();
#if JUCE_MAC
        Process::setDockIconVisible (false); // an accessory: no Dock icon or menu bar, but its editor windows can take the keyboard
#endif
        addDefaultFormatsToManager (formats);
        if (const auto args = getCommandLineParameterArray(); args.contains ("--scan"))
        {
            scan (out, args);
            return quit();
        }
        engine = std::make_unique<Engine> (out);
        strips.push_back (std::make_unique<Strip>()); // until a strips command: one strip, as before strips existed
        strips[0]->id = "main";
        engine->setStrips ({ strips[0].get() });
        trackFormats.registerBasicFormats();
        devices.addChangeListener (this);
        const auto plugin = findPlugin();
        emit (object ({ { "event", "ready" }, { "version", getApplicationVersion() },
                        { "plugin", plugin.exists() ? var (plugin.getFullPathName()) : var() } }));

        std::thread ([]
        {
            std::string line;
            while (std::getline (std::cin, line))
                MessageManager::callAsync ([s = String::fromUTF8 (line.c_str())] { if (auto* a = static_cast<App*> (JUCEApplication::getInstance())) a->handle (s); });
            MessageManager::callAsync ([] { JUCEApplication::quit(); }); // Electron closed our stdin (or died)
        }).detach();
    }

    void shutdown() override
    {
        if (! engine) return; // --scan
        stopTimer();
        closeAux(); // its null clock reads the engine
        closeDevice();
        editors.clear();
        engine->setStrips ({});
        engine->transport.setSource (nullptr);
        trackBuffer = nullptr; trackSource = nullptr; // before the engine's read-ahead thread they're registered with
        engine = nullptr; // stops the feed thread
        strips.clear(); // the plug-ins, after the engine stopped using them
    }

    void handle (const String& line)
    {
        const auto msg = JSON::parse (line);
        const auto id = msg["id"];
        auto reply = [&] (var v) { v.getDynamicObject()->setProperty ("id", id); v.getDynamicObject()->setProperty ("ok", true); emit (v); };
        auto refuse = [&] (const String& why) { emit (object ({ { "id", id }, { "ok", false }, { "error", why } })); };
        const auto cmd = msg["cmd"].toString();

        if (cmd == "list") return reply (object ({ { "types", list() } }));
        if (cmd == "open") { const auto err = open (msg); return err.isEmpty() ? reply (deviceInfo()) : refuse (err); }
        if (cmd == "route") { const auto err = route (msg); return err.isEmpty() ? reply (object ({})) : refuse (err); }
        if (cmd == "strips") { const auto err = setStrips (msg); return err.isEmpty() ? reply (stripList()) : refuse (err); }
        if (cmd == "mix") { const auto err = mix (msg); return err.isEmpty() ? reply (mixInfo (*stripOf (msg))) : refuse (err); }
        if (cmd == "close") { closeAux(); closeDevice(); return reply (object ({})); }
        if (cmd == "aux") { const auto err = openAux (msg); return err.isEmpty() ? reply (deviceInfo()) : refuse (err); }
        if (cmd == "monitor")
        {
            engine->setMonitor ((bool) msg["on"]);
            // `guitar` (default true until a strips command) is the first strip's monitor: the one-strip protocol's "track only"
            if (msg.hasProperty ("guitar") || ! stripsSent) strips[0]->monitor = ! msg.hasProperty ("guitar") || (bool) msg["guitar"];
            return reply (object ({}));
        }
        // the rack commands: of {strip} (an id), else the first strip
        static const StringArray rackCmds { "load", "amp", "add", "remove", "move", "bypass", "rack", "editor", "getState", "setState" };
        auto* st = stripOf (msg);
        if (st == nullptr && rackCmds.contains (cmd)) return refuse ("no such strip");
        if (cmd == "load")
        {
            const auto f = msg["path"].isString() ? File (msg["path"].toString()) : findPlugin();
            if (! f.exists()) return emit (object ({ { "id", id }, { "ok", false }, { "missing", true }, { "error", "TONE3000 plug-in not installed" } }));
            String err;
            auto s = make (f.getFullPathName(), {}, err);
            if (s == nullptr) return refuse (err);
            s->id = 0;
            editors.erase (st->amp.get()); // belongs to the old plug-in
            std::swap (st->amp, s);
            rebuild (*st);
            s = nullptr; // the old one, after the swap
            return reply (slotInfo (*st->amp));
        }
        if (cmd == "amp")
        {
            // an amp off the chain missed every device reopen: prepare it for the current buffer before it plays again
            if (st->amp && ! st->ampOn && (bool) msg["on"]) engine->prepareSlot (*st->amp);
            st->ampOn = (bool) msg["on"];
            rebuild (*st);
            return reply (object ({ { "latencySamples", st->latency() } }));
        }
        if (cmd == "add")
        {
            auto* side = msg["side"] == var ("pre") ? &st->pre : msg["side"] == var ("post") ? &st->post : nullptr;
            if (side == nullptr) return refuse ("side must be pre or post");
            if (side->size() >= 6) return refuse ("6 effects per side at most");
            String err;
            auto s = make (msg["file"].toString(), msg["uid"].toString(), err);
            if (s == nullptr) return refuse (err);
            s->id = ++lastId;
            auto& info = *s;
            side->insert (side->begin() + jlimit (0, (int) side->size(), (int) msg["index"]), std::move (s));
            rebuild (*st);
            return reply (slotInfo (info));
        }
        if (cmd == "remove" || cmd == "move" || cmd == "bypass")
        {
            Slots* list;
            auto it = find (*st, (int) msg["slot"], list);
            if (it == list->end()) return refuse ("no such effect");
            if (cmd == "bypass") { (*it)->bypass = (bool) msg["on"]; return reply (object ({})); }
            const auto at = it - list->begin();
            auto s = std::move (*it);
            list->erase (it);
            if (cmd == "move")
            {
                auto* to = msg["side"] == var ("post") ? &st->post : &st->pre;
                if (to->size() >= 6) { list->insert (list->begin() + at, std::move (s)); return refuse ("6 effects per side at most"); }
                to->insert (to->begin() + jlimit (0, (int) to->size(), (int) msg["index"]), std::move (s));
                rebuild (*st);
                return reply (rack (*st));
            }
            editors.erase (s.get());
            rebuild (*st);
            s->plugin->releaseResources(); // off the audio thread, after it stopped using it
            s = nullptr;
            return reply (rack (*st));
        }
        if (cmd == "rack") return reply (rack (*st));
        if (cmd == "editor" && ! msg["show"] && msg["slot"].isVoid()) { for (auto& [k, w] : editors) w->setVisible (false); return reply (object ({})); } // all
        if (cmd == "editor") { const auto err = showEditor (*st, (int) msg["slot"], (bool) msg["show"]); return err.isEmpty() ? reply (object ({})) : refuse (err); }
        if (cmd == "getState" || cmd == "setState")
        {
            auto* s = slot (*st, (int) msg["slot"]);
            if (s == nullptr) return refuse (msg["slot"].isVoid() || (int) msg["slot"] == 0 ? "no plug-in loaded" : "no such effect");
            auto* p = s->plugin.get();
            if (cmd == "setState")
            {
                MemoryOutputStream mo;
                if (! Base64::convertFromBase64 (mo, msg["state"].toString())) return refuse ("state is not base64");
                p->setStateInformation (mo.getData(), (int) mo.getDataSize());
                return reply (object ({ { "latencySamples", p->getLatencySamples() } }));
            }
            MemoryBlock mb;
            p->getStateInformation (mb);
            return reply (object ({ { "state", Base64::toBase64 (mb.getData(), mb.getSize()) } }));
        }
        if (cmd == "track") { const auto err = track (msg); return err.isEmpty() ? reply (trackInfo()) : refuse (err); }
        if (cmd == "jam.compile") { const auto err = compile (msg, id); if (err.isNotEmpty()) refuse (err); return; } // answers when written
        if (cmd.startsWith ("jam.")) { const auto err = jam (cmd.substring (4), msg); return err.isEmpty() ? reply (engine->jam.info()) : refuse (err); }
        if (cmd == "stats") return reply (stats());
        if (cmd == "quit") { reply (object ({})); return quit(); }
        refuse ("unknown command: " + cmd);
    }

private:
    using Slots = std::vector<std::unique_ptr<Slot>>;

    // ---------- the rack
    // A plug-in from a file (and, for effects, the scanned uid main.js checked), prepared for the running device.
    std::unique_ptr<Slot> make (const String& file, const String& uid, String& err)
    {
        OwnedArray<PluginDescription> found;
        for (auto* fmt : formats.getFormats()) if (fmt->fileMightContainThisPluginType (file)) fmt->findAllTypesForFile (found, file);
        PluginDescription* d = nullptr;
        for (auto* f : found) if (uid.isEmpty() || f->createIdentifierString() == uid) { d = f; break; }
        if (d == nullptr) { err = "no plug-in in " + file; return nullptr; }
        auto p = formats.createPluginInstance (*d, 48000.0, 64, err);
        if (! p) { err = "the plug-in failed to load: " + err; return nullptr; }
        auto s = std::make_unique<Slot>();
        s->uid = d->createIdentifierString();
        s->name = d->name;
        s->plugin = std::move (p);
        engine->prepareSlot (*s);
        return s;
    }

    // The chain the audio thread runs: PRE, the amp (if on and loaded), POST.
    void rebuild (Strip& st)
    {
        std::vector<Slot*> c;
        for (auto& s : st.pre) c.push_back (s.get());
        if (st.amp && st.ampOn) c.push_back (st.amp.get());
        for (auto& s : st.post) c.push_back (s.get());
        engine->setChain (st, std::move (c));
    }

    Slots::iterator find (Strip& st, int id, Slots*& list)
    {
        for (auto* l : { &st.pre, &st.post })
            for (auto it = l->begin(); it != l->end(); ++it)
                if ((*it)->id == id) { list = l; return it; }
        list = &st.pre;
        return st.pre.end();
    }
    Slot* slot (Strip& st, int id)
    {
        if (id == 0) return st.amp.get();
        Slots* l;
        auto it = find (st, id, l);
        return it == l->end() ? nullptr : it->get();
    }

    var slotInfo (Slot& s)
    {
        return object ({ { "slot", s.id }, { "uid", s.uid }, { "name", s.name }, { "latencySamples", s.plugin->getLatencySamples() },
                         { "bypass", s.bypass.load() }, { "hasEditor", s.plugin->hasEditor() } });
    }
    var rack (Strip& st)
    {
        Array<var> a, b;
        for (auto& s : st.pre) a.add (slotInfo (*s));
        for (auto& s : st.post) b.add (slotInfo (*s));
        return object ({ { "strip", st.id }, { "pre", a }, { "post", b }, { "amp", st.amp ? slotInfo (*st.amp) : var() }, { "ampOn", st.ampOn },
                         { "latencySamples", st.latency() } });
    }

    String showEditor (Strip& st, int id, bool show)
    {
        auto* s = slot (st, id);
        auto it = editors.find (s);
        if (! show) { if (s != nullptr && it != editors.end()) it->second->setVisible (false); return {}; }
        if (s == nullptr) return id == 0 ? "no plug-in loaded" : "no such effect";
        if (it == editors.end())
        {
            if (! s->plugin->hasEditor()) return "this plug-in has no window";
            auto* e = s->plugin->createEditorAndMakeActive();
            if (e == nullptr) return "the plug-in's window failed to open";
            it = editors.emplace (s, std::make_unique<EditorWindow> (s->name, e, [id, strip = st.id] { emit (object ({ { "event", "editor" }, { "strip", strip }, { "slot", id }, { "visible", false } })); })).first;
        }
        it->second->setVisible (true);
#if JUCE_MAC
        Process::makeForegroundProcess(); // the click was in Ping Floyd: bring the window in front of it
#endif
        it->second->toFront (true);
        return {};
    }

    // ---------- the console: up to 16 strips, each with its rack and fader
    Strip* stripOf (const var& msg)
    {
        if (msg["strip"].isVoid()) return strips[0].get();
        for (auto& s : strips) if (s->id == msg["strip"].toString()) return s.get();
        return nullptr;
    }
    // {list: [{id, inputs: [i] | [i, j]}]}: the new strip list, in order. A strip whose id survives keeps its rack and
    // mix; a removed strip's plug-ins are released after the audio thread lets go of them.
    String setStrips (const var& msg)
    {
        const auto* list = msg["list"].getArray();
        if (list == nullptr || list->isEmpty() || list->size() > Jam::MAX_TRACKS) return "list must hold 1-16 strips";
        StringArray ids;
        std::vector<std::pair<int, int>> ins;
        std::vector<int> buses;
        for (auto& v : *list)
        {
            const auto& sid = v["id"];
            if (! v.isObject() || ! sid.isString() || sid.toString().isEmpty() || sid.toString().length() > 32) return "each strip needs an id (1-32 characters)";
            if (ids.contains (sid.toString())) return "strip ids must differ";
            ids.add (sid.toString());
            int i0, i1;
            if (const auto err = inputs (v["inputs"], i0, i1); err.isNotEmpty()) return err;
            ins.push_back ({ i0, i1 });
            const auto& b = v["bus"];
            if (! b.isVoid() && (! (b.isInt() || b.isInt64()) || ((int) b != 0 && (int) b != 1))) return "bus must be 0 or 1";
            buses.push_back (b.isVoid() ? 0 : (int) b);
        }
        for (auto& s : strips)
            if (! ids.contains (s->id) && engine->jam.armed (s.get())) return "strip " + s->id + " has a take armed";
        std::vector<std::unique_ptr<Strip>> next;
        for (int k = 0; k < ids.size(); ++k)
        {
            auto it = std::find_if (strips.begin(), strips.end(), [&] (auto& s) { return s && s->id == ids[k]; });
            auto st = it != strips.end() ? std::move (*it) : std::make_unique<Strip>();
            st->id = ids[k];
            st->in0 = ins[(size_t) k].first; st->in1 = ins[(size_t) k].second; st->bus = buses[(size_t) k];
            next.push_back (std::move (st));
        }
        std::vector<Strip*> live;
        for (auto& s : next) live.push_back (s.get());
        engine->setStrips (std::move (live));
        std::swap (strips, next);
        for (auto& gone : next) // what's left of the old list: removed strips, off the air now
            if (gone)
            {
                std::vector<Slot*> all { gone->amp.get() };
                for (auto* l : { &gone->pre, &gone->post }) for (auto& s : *l) all.push_back (s.get());
                for (auto* s : all) if (s != nullptr) { editors.erase (s); s->plugin->releaseResources(); }
            }
        stripsSent = true;
        return {};
    }
    // [i] (one channel, duplicated to stereo) or [i, j] (a stereo pair)
    static String inputs (const var& v, int& i0, int& i1)
    {
        const auto* a = v.getArray();
        const auto ok = [] (const var& x) { return (x.isInt() || x.isInt64()) && (int) x >= 0 && (int) x <= 63; };
        if (a == nullptr || a->isEmpty() || a->size() > 2 || ! ok ((*a)[0]) || (a->size() == 2 && ! ok ((*a)[1]))) return "inputs must be 1 or 2 channels (0-63)";
        i0 = (*a)[0]; i1 = a->size() == 2 ? (int) (*a)[1] : -1;
        return {};
    }
    var stripList()
    {
        Array<var> a;
        for (auto& s : strips)
        {
            Array<var> ins { s->in0.load() };
            if (s->in1 >= 0) ins.add (s->in1.load());
            a.add (object ({ { "id", s->id }, { "inputs", ins }, { "bus", s->bus.load() } }));
        }
        return object ({ { "strips", a } });
    }
    // {strip?, gain?: dB (up to +18; -100 or less: silence), pan?: -1..1, mute?, solo?, send?, monitor?}: all checked first
    String mix (const var& msg)
    {
        auto* st = stripOf (msg);
        if (st == nullptr) return "no such strip";
        const auto isNum = [] (const var& v) { return v.isInt() || v.isInt64() || v.isDouble(); };
        if (msg.hasProperty ("gain") && (! isNum (msg["gain"]) || ! std::isfinite ((double) msg["gain"]) || (double) msg["gain"] > 18)) return "gain must be a number of dB, at most 18";
        if (msg.hasProperty ("pan") && (! isNum (msg["pan"]) || ! (std::abs ((double) msg["pan"]) <= 1))) return "pan must be -1 to 1";
        for (auto* k : { "mute", "solo", "send", "monitor" })
            if (msg.hasProperty (k) && ! msg[k].isBool()) return String (k) + " must be true or false";
        if (msg.hasProperty ("gain")) { st->db = jmax (-100.0f, (float) msg["gain"]); st->gain = Decibels::decibelsToGain (st->db, -100.0f); }
        if (msg.hasProperty ("pan")) st->pan = (float) msg["pan"];
        if (msg.hasProperty ("mute")) st->mute = (bool) msg["mute"];
        if (msg.hasProperty ("solo")) st->solo = (bool) msg["solo"];
        if (msg.hasProperty ("send")) st->send = (bool) msg["send"];
        if (msg.hasProperty ("monitor")) st->monitor = (bool) msg["monitor"];
        return {};
    }
    var mixInfo (Strip& s)
    {
        return object ({ { "strip", s.id }, { "gain", s.db }, { "pan", s.pan.load() }, { "mute", s.mute.load() }, { "solo", s.solo.load() },
                         { "send", s.send.load() }, { "monitor", s.monitor.load() } });
    }
    // Each strip's post-fader peak and RMS since the last call, in dBFS (-100: silence)
    var levels()
    {
        auto* o = new DynamicObject();
        const auto db = [] (float x) { return std::round (Decibels::gainToDecibels ((double) x, -100.0) * 10.0) / 10.0; }; // 0.1 dB: short lines
        for (auto& s : strips)
        {
            const float pk = s->peak.exchange (0), sq = s->sumSq.exchange (0);
            const int n = s->count.exchange (0);
            o->setProperty (s->id, object ({ { "peak", db (pk) }, { "rms", db (n > 0 ? std::sqrt (sq / (float) n) : 0.0f) } }));
        }
        const auto bus = [&] (std::atomic<float>& p) { return object ({ { "peak", db (p.exchange (0)) } }); }; // above 0: clipped
        return object ({ { "event", "levels" }, { "strips", var (o) }, { "bus", object ({ { "call", bus (engine->callPeak) }, { "voice", bus (engine->voicePeak) }, { "monitor", bus (engine->monPeak) } }) } });
    }

    // ---------- the backing track
    String track (const var& msg)
    {
        auto& t = engine->transport;
        if (msg["unload"]) { t.stop(); t.setSource (nullptr); trackBuffer = nullptr; trackSource = nullptr; trackName = {}; return {}; }
        if (msg["load"].isString())
        {
            const File f (msg["load"].toString());
            auto* reader = trackFormats.createReaderFor (f);
            if (reader == nullptr) return "can't read " + f.getFileName() + " (WAV, AIFF, FLAC, Ogg or MP3)";
            auto src = std::make_unique<AudioFormatReaderSource> (reader, true);
            src->setLooping (msg.hasProperty ("loop") ? (bool) msg["loop"] : trackSource && trackSource->isLooping()); // before the read-ahead fills
            t.stop();
            auto buffer = std::make_unique<BufferingAudioSource> (src.get(), engine->readAhead, false, 96000, 2);
            t.setSource (buffer.get(), 0, nullptr, reader->sampleRate, 2); // resampled to the device's 48 kHz
            trackBuffer = std::move (buffer); // the old ones, after the transport let go of them
            trackSource = std::move (src);
            trackName = f.getFileName();
        }
        if (trackSource == nullptr) return "no track loaded";
        if (msg.hasProperty ("loop")) trackSource->setLooping ((bool) msg["loop"]);
        if (msg.hasProperty ("volume")) t.setGain (jlimit (0.0f, 1.0f, (float) msg["volume"]));
        if (msg.hasProperty ("seek")) t.setPosition (jlimit (0.0, t.getLengthInSeconds(), (double) msg["seek"]));
        if (msg.hasProperty ("play"))
        {
            if (! (bool) msg["play"]) t.stop();
            else
            {
                if (t.hasStreamFinished()) t.setPosition (0);
                AudioBuffer<float> probe (2, 8192); // the read-ahead holds the start: playing earlier inserts silence (the track would slip)
                trackBuffer->waitForNextAudioBlockReady (AudioSourceChannelInfo (probe), 2000);
                t.start();
            }
        }
        return {};
    }
    var trackInfo()
    {
        auto& t = engine->transport;
        if (trackSource == nullptr) return object ({ { "loaded", false } });
        return object ({ { "loaded", true }, { "name", trackName }, { "pos", t.getCurrentPosition() }, { "dur", t.getLengthInSeconds() },
                         { "playing", t.isPlaying() }, { "loop", trackSource->isLooping() }, { "volume", t.getGain() },
                         { "syncMs", engine->trackDelay() / 48.0 } });
    }

    // ---------- the jam room
    // jam.compile {parts: [{file, in, length}], out}: all checked here, written on a thread that answers id when done
    String compile (const var& msg, const var& id)
    {
        const auto* ps = msg["parts"].getArray();
        if (ps == nullptr || ps->isEmpty() || ps->size() > 32) return "parts must be a list of 1-32";
        const auto outPath = msg["out"].toString();
        const File out (File::isAbsolutePath (outPath) ? outPath : String());
        if (out == File() || ! out.hasFileExtension ("flac")) return "out must be an absolute .flac path";
        if (out.exists() || out.getSiblingFile (out.getFileNameWithoutExtension() + ".part.flac").exists()) return out.getFileName() + " exists";
        const auto whole = [] (const var& v) { return (v.isInt() || v.isInt64() || v.isDouble()) && (double) v == std::floor ((double) v); };
        std::vector<Jam::Part> parts;
        for (auto& pv : *ps)
        {
            if (! pv.isObject()) return "each part must be an object";
            const auto path = pv["file"].toString();
            if (! File::isAbsolutePath (path) || ! (File (path).hasFileExtension ("flac") || File (path).hasFileExtension ("wav"))) return "parts need absolute .flac or .wav paths";
            std::unique_ptr<AudioFormatReader> r (trackFormats.createReaderFor (File (path)));
            if (r == nullptr) return "can't read " + File (path).getFileName();
            if (r->sampleRate != 48000.0 || r->numChannels < 1 || r->numChannels > 2) return File (path).getFileName() + " isn't 48 kHz mono or stereo";
            if (! whole (pv["in"]) || ! whole (pv["length"])) return "in and length must be whole samples";
            const auto in = (int64) pv["in"], length = (int64) pv["length"];
            if (in < 0 || length <= 0 || in + length > r->lengthInSamples) return File (path).getFileName() + ": in and length must fit the file";
            parts.push_back ({ std::move (r), in, length });
        }
        engine->jam.compile (std::move (parts), out, id);
        return {};
    }
    String jam (const String& cmd, const var& msg)
    {
        auto& j = engine->jam;
        const auto isNum = [] (const var& v) { return v.isInt() || v.isInt64() || v.isDouble(); };
        // a position (48 kHz samples), or the fallback if missing; not a number: -1, which every caller refuses
        const auto pos = [&] (const var& v, int64 fallback) { return v.isVoid() ? fallback : isNum (v) ? (int64) v : (int64) -1; };
        if (cmd == "state") return {};
        if (cmd == "tempo") // any of {bpm, beats, click, level, countIn}; all checked before any is set
        {
            const struct { const char* key; double lo, hi; bool whole; } ranges[] = { { "bpm", 20, 300, false }, { "beats", 1, 12, true },
                                                                                       { "level", 0, 1, false }, { "countIn", 0, 2, true } };
            for (auto& r : ranges)
            {
                const auto& v = msg[r.key];
                const double x = v;
                if (msg.hasProperty (r.key) && (! isNum (v) || x < r.lo || x > r.hi || (r.whole && x != std::floor (x))))
                    return String (r.key) + " must be " + (r.whole ? "a whole number " : "a number ") + String (r.lo) + "-" + String (r.hi);
            }
            if (msg.hasProperty ("click") && ! msg["click"].isBool()) return "click must be true or false";
            if (msg.hasProperty ("bpm")) j.bpm = (double) msg["bpm"];
            if (msg.hasProperty ("beats")) j.beats = (int) msg["beats"];
            if (msg.hasProperty ("level")) j.level = (float) msg["level"];
            if (msg.hasProperty ("countIn")) j.countIn = (int) msg["countIn"];
            if (msg.hasProperty ("click")) j.click = (bool) msg["click"];
            return {};
        }
        if (cmd == "play") { j.play(); return {}; }
        if (cmd == "stop") { j.stop(); return {}; }
        if (cmd == "mix")
        {
            auto* t = isNum (msg["track"]) ? j.track ((int) msg["track"]) : nullptr;
            if (t == nullptr) return "no such track";
            if (msg.hasProperty ("gain")) t->gain = jlimit (0.0f, 8.0f, (float) msg["gain"]);
            if (msg.hasProperty ("pan")) t->pan = jlimit (-1.0f, 1.0f, (float) msg["pan"]);
            if (msg.hasProperty ("mute")) t->mute = (bool) msg["mute"];
            if (msg.hasProperty ("solo")) t->solo = (bool) msg["solo"];
            if (msg.hasProperty ("stereo")) t->stereo = (bool) msg["stereo"];
            return {};
        }
        if (cmd == "arm")
        {
            // {takes: [{strip?, file, dry?}]}, or the one-take form {file, dry?} (the first strip); no take (file null): disarm
            Array<var> list;
            if (msg.hasProperty ("takes")) { if (! msg["takes"].isArray()) return "takes must be a list"; list = *msg["takes"].getArray(); }
            else if (! msg["file"].isVoid()) list.add (msg);
            if (list.isEmpty()) { j.disarm(); return j.isRecording() ? "recording" : String(); }
            const auto& adjust = msg["adjust"]; // signed samples added to the latency compensation ("recording offset")
            if (! adjust.isVoid() && (! isNum (adjust) || std::abs ((double) adjust) > 48000 || (double) adjust != std::floor ((double) adjust)))
                return "adjust must be whole samples, -48000 to 48000";
            std::vector<Jam::Arm> arms;
            for (auto& t : list)
            {
                if (! t.isObject()) return "each take must be an object";
                auto* st = stripOf (t);
                if (st == nullptr) return "no such strip";
                for (auto& a : arms) if (a.strip == st) return "one take per strip";
                const auto file = t["file"].toString(), dry = t["dry"].toString();
                if (! File::isAbsolutePath (file) || (dry.isNotEmpty() && ! File::isAbsolutePath (dry))) return "takes need absolute paths";
                arms.push_back ({ st, File (file), dry.isEmpty() ? File() : File (dry) });
            }
            return j.arm (arms, adjust.isVoid() ? 0 : (int) adjust);
        }
        if (cmd == "record")
        {
            if (! (bool) msg["on"]) { j.punchOut(); return {}; }
            if (! nullOpen && devices.getCurrentAudioDevice() == nullptr) return "no device open";
            // each take lags the playhead by the round trip; a processed one also by its strip's plug-ins
            return j.record ([this] (const Strip& s) { return pathLatency (s); });
        }
        if (j.isRecording()) return "recording"; // the timeline is locked while a take records
        if (cmd == "seek")
        {
            const auto p = pos (msg["pos"], -1);
            if (p < 0) return "pos must be a sample position (0 or more)";
            j.seek (p);
            return {};
        }
        if (cmd == "loop")
        {
            const auto s = pos (msg["start"], 0), e = pos (msg["end"], 0);
            if (msg.hasProperty ("end") && (s < 0 || e - s < 4800)) return "a loop is at least 0.1 s (4800 samples)";
            j.setLoop (s, msg.hasProperty ("end") ? e : 0); // no end: off
            return {};
        }
        if (cmd == "load")
        {
            // {tracks: [{gain?, pan?, mute?, solo?, stereo?, clips: [{file, start, in?, length?}]}]}, positions in 48 kHz samples
            const auto* ts = msg["tracks"].getArray();
            if (ts == nullptr) return "tracks must be a list";
            if (ts->size() > Jam::MAX_TRACKS) return String (Jam::MAX_TRACKS) + " tracks at most";
            Jam::Tracks tracks;
            int clips = 0;
            for (auto& tv : *ts)
            {
                if (! tv.isObject()) return "each track must be an object";
                if (tv.hasProperty ("clips") && ! tv["clips"].isArray()) return "clips must be a list";
                auto t = std::make_unique<JamTrack>();
                t->gain = jlimit (0.0f, 8.0f, tv.hasProperty ("gain") ? (float) tv["gain"] : 1.0f);
                t->pan = jlimit (-1.0f, 1.0f, (float) tv["pan"]);
                t->mute = (bool) tv["mute"]; t->solo = (bool) tv["solo"];
                t->stereo = ! tv.hasProperty ("stereo") || (bool) tv["stereo"];
                t->l = t->gain * jmin (1.0f, 1.0f - t->pan); t->r = t->gain * jmin (1.0f, 1.0f + t->pan); // no ramp in the first block
                const auto* cs = tv["clips"].getArray();
                for (int k = 0; cs != nullptr && k < cs->size(); ++k)
                {
                    const auto& cv = (*cs)[k];
                    if (! cv.isObject()) return "each clip must be an object";
                    if (++clips > 512) return "512 clips at most";
                    const auto path = cv["file"].toString();
                    if (! File::isAbsolutePath (path)) return "clip files need absolute paths";
                    auto c = std::make_unique<JamClip>();
                    c->reader.reset (trackFormats.createReaderFor (File (path)));
                    if (c->reader == nullptr || c->reader->sampleRate <= 0) return "can't read " + File (path).getFileName() + " (WAV, AIFF, FLAC, Ogg or MP3)";
                    const auto rate = c->reader->sampleRate;
                    const auto len = (int64) ((double) c->reader->lengthInSamples * 48000.0 / rate); // at 48 kHz
                    c->start = pos (cv["start"], 0);
                    c->in = pos (cv["in"], 0);
                    c->length = jmin (pos (cv["length"], len), len - c->in);
                    if (c->start < 0 || c->in < 0 || c->length <= 0) return File (path).getFileName() + ": start, in and length must fit the file";
                    if (rate != 48000.0)
                    {
                        c->source = std::make_unique<AudioFormatReaderSource> (c->reader.get(), false);
                        c->resampler = std::make_unique<ResamplingAudioSource> (c->source.get(), false, 2);
                        c->resampler->setResamplingRatio (rate / 48000.0);
                        c->resampler->prepareToPlay (Jam::CHUNK, 48000.0);
                    }
                    t->clips.push_back (std::move (c));
                }
                tracks.push_back (std::move (t));
            }
            j.setTracks (std::move (tracks)); // stops; the old ones are freed here
            return {};
        }
        return "unknown command: jam." + cmd;
    }

    // ---------- the device
    String open (const var& msg)
    {
        closeDevice();
        const auto type = msg["type"].toString();
        const double rate = msg.hasProperty ("rate") ? (double) msg["rate"] : 48000.0;
        const int buffer = msg.hasProperty ("buffer") ? (int) msg["buffer"] : 64;
        if (rate != 48000.0) return "only 48000 Hz is supported (the call runs at 48 kHz)";
        if (buffer < 16 || buffer > 4096) return "buffer must be 16-4096 frames";
        if (type == "null")
        {
            engine->setDeviceLatency (2 * buffer);
            engine->mainIns = Engine::NULL_CH;
            engine->startClock (rate, buffer);
            nullOpen = true; nullBuffer = buffer;
        }
        else
        {
            devices.getAvailableDeviceTypes(); // creates them
            devices.setCurrentAudioDeviceType (type, true);
            if (devices.getCurrentDeviceTypeObject() == nullptr || devices.getCurrentDeviceTypeObject()->getTypeName() != type)
                return "no device type " + type;
            auto setup = devices.getAudioDeviceSetup();
            setup.inputDeviceName = msg["device"].toString();
            setup.outputDeviceName = msg.hasProperty ("output") ? msg["output"].toString() : setup.inputDeviceName;
            String mic; // a mic alone (the built-in one): the default output output-only, the mic as the aux (its own rate, resampled)
            if (auto* t = devices.getCurrentDeviceTypeObject(); ! msg.hasProperty ("output") && t->hasSeparateInputsAndOutputs())
            {
                t->scanForDevices();
                const auto outs = t->getDeviceNames (false);
                if (! outs.contains (setup.outputDeviceName))
                {
                    mic = setup.inputDeviceName;
                    setup.inputDeviceName = {};
                    setup.outputDeviceName = outs[t->getDefaultDeviceIndex (false)];
                }
            }
            setup.sampleRate = rate;
            setup.bufferSize = buffer;
            setup.useDefaultInputChannels = setup.useDefaultOutputChannels = false;
            setup.inputChannels.clear(); setup.inputChannels.setRange (0, 64, true); // every channel: picking another needs no reopen
            setup.outputChannels.clear(); setup.outputChannels.setRange (0, 64, true);
            if (auto err = devices.setAudioDeviceSetup (setup, true); err.isNotEmpty()) return err;
            auto* d = devices.getCurrentAudioDevice();
            if (d == nullptr) return "no device open";
            if (d->getCurrentSampleRate() != 48000.0) { const auto r = d->getCurrentSampleRate(); devices.closeAudioDevice(); return "the device runs at " + String (r) + " Hz, not 48000"; }
            if (mixAt48 (type, d->getCurrentBufferSizeSamples()))
            {
                if (mic.isEmpty()) { devices.closeAudioDevice(); return set48 (d->getName()); }
                warning = set48 (d->getName()) + ", or what you hear may crackle"; // output only: no input to lose frames
            }
            engine->setDeviceLatency (d->getInputLatencyInSamples() + d->getOutputLatencyInSamples());
            engine->mainIns = d->getInputChannelNames().size();
            devices.addAudioCallback (engine.get());
            if (mic.isNotEmpty())
            {
                if (auto err = openAux (object ({ { "type", type }, { "device", mic } })); err.isNotEmpty()) { closeDevice(); return err; }
                micMain = mic;
            }
        }
        startTimer (50);
        return {};
    }

    String route (const var& msg)
    {
        const auto* ins = msg["inputs"].getArray();
        const auto* outs = msg["outputs"].getArray();
        const int i0 = ins && ins->size() > 0 ? (int) (*ins)[0] : 0, i1 = ins && ins->size() > 1 ? (int) (*ins)[1] : -1;
        const int o0 = outs && outs->size() > 0 ? (int) (*outs)[0] : 0;
        if (i0 < 0 || i0 > 63 || i1 < -1 || i1 > 63 || o0 < 0 || o0 > 63) return "no such channel";
        auto* st = stripOf (msg); // the inputs of {strip}, else the first strip (the one-strip protocol)
        if (st == nullptr) return "no such strip";
        st->in0 = i0; st->in1 = i1;
        engine->setOutput (o0);
        return {};
    }

    // ---------- the aux device: {type, device} opens it input-only at 48 kHz, else at its own rate (resampled), closing any
    // other; {off: true} closes it (not the mic of a mic-alone main device)
    // Windows shared mode converts a 44.1 kHz mix to the 48 kHz we ask for, but JUCE sizes its blocks at the mix rate (441
    // frames for 10 ms): an input then loses frames every block (choppy, endless underruns). Such a block isn't whole 48 kHz
    // milliseconds. The main device's input refuses it; an aux opens at the mix rate instead; an output-only main warns.
    static bool mixAt48 (const String& type, int block) { return type.startsWith ("Windows Audio") && (block * 1000) % 48000 != 0; }
    static String set48 (const String& name) { return name + " is set to 44.1 kHz in Windows: set it to 48000 Hz (Sound settings, the device's Properties, Advanced)"; }

    String openAux (const var& msg)
    {
        if ((bool) msg["off"] && micMain.isNotEmpty()) return {}; // the main device's own input
        closeAux();
        micMain = {};
        if ((bool) msg["off"]) return {};
        const auto type = msg["type"].toString(), name = msg["device"].toString();
        auto a = std::make_unique<Aux>();
        a->name = name.isNotEmpty() ? name : "Null (test tone)";
        if (type == "null")
        {
            a->block = a->inLatency = 256; // like a built-in mic's buffer
            a->names = { "330 Hz", "440 Hz + Out 1" };
            if (name.endsWith ("44.1")) a->rate = 44100; // a mic Windows runs at 44.1 kHz
        }
        else
        {
            AudioIODeviceType* t = nullptr;
            for (auto* x : devices.getAvailableDeviceTypes()) if (x->getTypeName() == type) t = x;
            if (t == nullptr) return "no device type " + type;
            t->scanForDevices();
            if (! t->getDeviceNames (true).contains (name)) return "no input device " + name;
            a->device.reset (t->createDevice ({}, name));
            if (a->device == nullptr) return "can't open " + name;
            BigInteger ins;
            ins.setRange (0, jmin (32, a->device->getInputChannelNames().size()), true);
            auto* d = a->device.get();
            auto err = d->open (ins, {}, 48000.0, mainBlock());
            if (err.isNotEmpty() || d->getCurrentSampleRate() != 48000.0 || mixAt48 (type, d->getCurrentBufferSizeSamples()))
            {
                // it can't run at 48 kHz: reopen at its own rate (44.1 kHz when its blocks say so, else its current rate, else the
                // highest it lists below 48 kHz, else its first) and resample
                const int blk = d->getCurrentBufferSizeSamples();
                double r = err.isNotEmpty() ? 0 : mixAt48 (type, blk) ? ((blk * 1000) % 44100 == 0 ? 44100.0 : 0) : d->getCurrentSampleRate();
                if (r <= 0 || r == 48000.0)
                {
                    double other = 0;
                    r = 0;
                    for (auto x : d->getAvailableSampleRates()) { if (x < 48000.0) r = jmax (r, x); else if (x != 48000.0 && other <= 0) other = x; }
                    if (r <= 0) r = other > 0 ? other : 44100.0;
                }
                d->close();
                err = d->open (ins, {}, r, roundToInt (mainBlock() * r / 48000.0));
                if (err.isEmpty()) a->rate = d->getCurrentSampleRate();
            }
            if (err.isNotEmpty()) return name + ": " + err + " (in use by another app, or by your ASIO driver?)";
            if (a->rate < 8000.0 || a->rate > 384000.0) return name + " runs at " + String (a->rate) + " Hz";
            a->names = a->device->getInputChannelNames();
            a->names.removeRange (32, a->names.size());
            a->block = a->device->getCurrentBufferSizeSamples();
            a->inLatency = a->device->getInputLatencyInSamples();
        }
        a->channels = jmax (1, a->names.size());
        a->nominal = a->rate / 48000.0;
        a->ring.setSize (a->channels, Aux::RING);
        a->ring.clear();
        engine->setAux (a.get());
        if (a->device) a->device->start (a.get());
        else
            a->clock = std::thread ([a = a.get(), e = engine.get()]
            {
                // the null aux device: its own clock 0.1% fast (the drift correction at work), input latency one block
                const int b = a->block;
                AudioBuffer<float> ins (2, b);
                const double r = a->rate * 1.001, start = Time::getMillisecondCounterHiRes();
                int64 done = 0;
                while (a->running)
                {
                    const auto due = (int64) ((Time::getMillisecondCounterHiRes() - start) * r / 1000.0);
                    for (int k = 0; done + b <= due && k < 100; ++k, done += b)
                    {
                        for (int i = 0; i < b; ++i)
                        {
                            const double s = (double) (done + i) / r;
                            ins.setSample (0, i, 0.05f * (float) std::sin (MathConstants<double>::twoPi * 330.0 * s));
                            ins.setSample (1, i, 0.05f * (float) std::sin (MathConstants<double>::twoPi * 440.0 * s) + e->heard (start + (s - b / r) * 1000.0, a->running));
                        }
                        a->write (ins.getArrayOfReadPointers(), 2, b);
                    }
                    if (done + b <= due) done = due;
                    Thread::sleep (1);
                }
            });
        aux = std::move (a);
        return {};
    }
    void closeAux()
    {
        if (! aux) return;
        engine->setAux (nullptr);
        aux = nullptr; // stops its device or clock
    }
    int mainBlock()
    {
        auto* d = devices.getCurrentAudioDevice();
        return nullOpen ? nullBuffer : d ? d->getCurrentBufferSizeSamples() : 64;
    }
    // The aux path's delay, in place of the main input latency: its input latency and the FIFO's (its smoothed fill, or
    // the target before it runs: a drift at the ratio's limit holds it above the target; less the engine's block read at
    // once, plus half an aux block: on average that long since its last block arrived)
    int auxLatency()
    {
        const int n = mainBlock();
        const double fill = aux->fillNow > 0 ? (double) aux->fillNow : (double) aux->target (n);
        // in its frames (less the cubic's frame before the read point), then at 48 kHz
        return (int) std::lround ((aux->inLatency + fill - 1 + aux->block / 2.0) / aux->nominal) - n;
    }
    // What a strip's input lags the playhead by: the driver's in + out, or (on the aux device) main out + the aux path.
    int pathLatency (const Strip& s)
    {
        if (! aux || s.in0 < engine->mainIns) return engine->getDeviceLatency();
        auto* d = devices.getCurrentAudioDevice();
        return (nullOpen ? nullBuffer : d ? d->getOutputLatencyInSamples() : 0) + auxLatency();
    }

    void closeDevice()
    {
        stopTimer();
        engine->stopClock();
        engine->setMonitor (false); // a reopened device starts silent: the app turns it on again
        engine->transport.stop();
        engine->jam.stop(); // a take under way is kept, up to here
        nullOpen = false;
        warning = {};
        if (micMain.isNotEmpty()) closeAux(); // the main device's input
        micMain = {};
        devices.removeAudioCallback (engine.get());
        devices.closeAudioDevice();
    }

    // the main device's, plus the inputs with the aux device's after them
    var deviceInfo()
    {
        auto v = mainInfo();
        auto* o = v.getDynamicObject();
        Array<var> names;
        if (auto* a = o->getProperty ("inputNames").getArray()) names = *a;
        const int mainIns = names.size();
        if (aux) for (auto& n : aux->names) names.add (aux->name + ": " + n);
        o->setProperty ("inputNames", names);
        o->setProperty ("mainInputs", mainIns);
        o->setProperty ("aux", aux ? var (aux->name) : var());
        o->setProperty ("auxLatencySamples", aux ? auxLatency() : 0);
        o->setProperty ("auxRate", aux ? var (aux->rate) : var());
        if (warning.isNotEmpty()) o->setProperty ("warning", warning);
        return v;
    }
    var mainInfo()
    {
        Array<var> sizes, ins, outs;
        if (nullOpen)
        {
            for (int c = 1; c <= Engine::NULL_CH; ++c) { ins.add (c <= 2 ? "Test tone " + String (c) : "Loopback " + String (c - 2)); outs.add ("Out " + String (c)); }
            return object ({ { "type", "null" }, { "name", "Null (test tone)" }, { "rate", 48000 }, { "buffer", nullBuffer }, { "inLatency", nullBuffer }, { "outLatency", nullBuffer },
                             { "bufferSizes", Array<var> { 64, 128, 256 } }, { "inputNames", ins }, { "outputNames", outs },
                             { "roundTripMs", latencyMs() } });
        }
        auto* d = devices.getCurrentAudioDevice();
        if (d == nullptr) return object ({});
        for (auto s : d->getAvailableBufferSizes()) sizes.add (s);
        for (auto& n : d->getInputChannelNames()) ins.add (n);
        for (auto& n : d->getOutputChannelNames()) outs.add (n);
        return object ({ { "type", d->getTypeName() }, { "name", d->getName() }, { "rate", d->getCurrentSampleRate() },
                         { "buffer", d->getCurrentBufferSizeSamples() }, { "bufferSizes", sizes }, { "inputNames", ins }, { "outputNames", outs },
                         { "inLatency", d->getInputLatencyInSamples() }, { "outLatency", d->getOutputLatencyInSamples() },
                         { "roundTripMs", latencyMs() } });
    }

    // What the driver reports for in + out plus every plug-in's own latency (not a cable measurement).
    double latencyMs()
    {
        const int pl = strips[0]->latency(); // the first strip's
        if (nullOpen) return (2 * nullBuffer + pl) * 1000.0 / 48000.0;
        auto* d = devices.getCurrentAudioDevice();
        return d ? (d->getInputLatencyInSamples() + d->getOutputLatencyInSamples() + pl) * 1000.0 / d->getCurrentSampleRate() : 0.0;
    }

    var stats()
    {
        auto v = engine->take();
        auto* o = v.getDynamicObject();
        auto* d = devices.getCurrentAudioDevice();
        o->setProperty ("open", nullOpen || d != nullptr);
        o->setProperty ("roundTripMs", latencyMs());
        o->setProperty ("pluginLatencySamples", strips[0]->latency());
        Array<var> st; // per strip: its rack's plug-ins, their latency, and the most time it took in a callback since the last stats
        for (auto& s : strips)
            st.add (object ({ { "id", s->id }, { "plugins", (int) s->chain.size() }, { "latencySamples", s->latency() }, { "processMaxMs", s->cpuMax.exchange (0) } }));
        o->setProperty ("strips", st);
        o->setProperty ("trackDelaySamples", engine->trackDelay());
        o->setProperty ("buffer", nullOpen ? nullBuffer : d ? d->getCurrentBufferSizeSamples() : 0);
        o->setProperty ("dropouts", nullOpen ? 0 : devices.getXRunCount()); // since the device opened
        o->setProperty ("cpu", nullOpen ? 0.0 : devices.getCpuUsage());
        o->setProperty ("aux", aux ? object ({ { "underruns", aux->underruns.load() }, { "overruns", aux->overruns.load() },
                                               { "fill", std::round (aux->fillNow.load()) }, { "ratio", aux->ratioNow.load() }, { "rate", aux->rate } }) : var());
        return v;
    }

    var list()
    {
        Array<var> types;
        for (auto* t : devices.getAvailableDeviceTypes())
        {
            t->scanForDevices();
            Array<var> ins, outs;
            for (auto& n : t->getDeviceNames (true)) ins.add (n);
            for (auto& n : t->getDeviceNames (false)) outs.add (n);
            types.add (object ({ { "type", t->getTypeName() }, { "inputs", ins }, { "outputs", outs } }));
        }
        types.add (object ({ { "type", "null" }, { "inputs", Array<var> { "Null (test tone)" } }, { "outputs", Array<var> { "Null (test tone)" } } }));
        return types;
    }

    // ---------- plug-in scan (pf-host --scan, its own process)
    void scan (FILE* out, const StringArray& args)
    {
        auto line = [out] (const var& v) { std::fprintf (out, "%s\n", JSON::toString (v, true).toRawUTF8()); std::fflush (out); };
        StringArray skip;
        for (int i = 0; i + 1 < args.size(); ++i) if (args[i] == "--skip") skip.add (args[i + 1]);
        VST3PluginFormat vst3;
        for (auto& file : vst3.searchPathsForPlugins (vst3.getDefaultLocationsToSearch(), true, false))
        {
            if (skip.contains (file)) continue;
            line (object ({ { "scanning", file } })); // main.js blames this file if we die or hang now
            OwnedArray<PluginDescription> found;
            vst3.findAllTypesForFile (found, file);
            for (auto* d : found)
                if (! d->isInstrument && (d->numInputChannels > 0 || d->category.startsWith ("Fx"))) // effects (some report no buses until loaded)
                    line (object ({ { "plugin", object ({ { "name", d->name }, { "vendor", d->manufacturerName }, { "category", d->category },
                                                          { "file", d->fileOrIdentifier }, { "uid", d->createIdentifierString() } }) } }));
        }
        line (object ({ { "done", true } }));
    }

    void timerCallback() override
    {
        if (stripsSent) emit (levels()); // 20x a second, once the app speaks strips (today's page re-renders on any unknown event)
        if (++ticks % 5) return;
        if (trackSource) { auto v = trackInfo(); v.getDynamicObject()->setProperty ("event", "track"); emit (v); } // 4x a second
        if (engine->jam.loaded()) { auto v = engine->jam.info(); v.getDynamicObject()->setProperty ("event", "jam"); emit (v); }
        if (ticks % 20) return;
        if (aux && Time::getMillisecondCounterHiRes() - aux->lastWrite > 1500.0) // JUCE's input thread ends after 1 s without data
        {
            if (! aux->silentSaid) emit (object ({ { "event", "error" }, { "message", aux->name + " stopped sending sound (unplugged?): pick it again." } }));
            aux->silentSaid = true;
        }
        auto v = stats();
        v.getDynamicObject()->setProperty ("event", "stats");
        emit (v);
    }

    // The interface was unplugged or its driver stopped: say so (the app shows it and may reopen).
    void changeListenerCallback (ChangeBroadcaster*) override
    {
        if (isTimerRunning() && ! nullOpen && devices.getCurrentAudioDevice() == nullptr)
        {
            stopTimer();
            engine->jam.stop();
            emit (object ({ { "event", "closed" } }));
        }
    }

    AudioPluginFormatManager formats;
    AudioFormatManager trackFormats;
    AudioDeviceManager devices;
    std::unique_ptr<Engine> engine;
    std::unique_ptr<Aux> aux; // after the engine: destroyed (stopped) first
    String micMain, warning; // the aux that is a mic-alone main device's input; the open device's warning (open's reply)
    std::vector<std::unique_ptr<Strip>> strips; // the console, in order (at least one)
    bool stripsSent = false; // false: the one-strip protocol (one strip, "main", routed by route)
    int lastId = 0, ticks = 0;
    std::map<Slot*, std::unique_ptr<EditorWindow>> editors;
    std::unique_ptr<AudioFormatReaderSource> trackSource;
    std::unique_ptr<BufferingAudioSource> trackBuffer;
    String trackName;
    bool nullOpen = false;
    int nullBuffer = 64;
};

START_JUCE_APPLICATION (App)
