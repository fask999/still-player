
#define main still_dsd_original_contract_main
#include "still-dsd-contract.cpp"
#undef main

extern "C" int still_protocol_main(int argc, char **argv);

int main(int argc, char **argv)
{
    if (argc != 2)
        return 2;
    FakeWasapi fixture;
    fixture.event_mode = false;
    fixture.bits = std::strcmp(argv[1], "dop24") == 0 ? 24u : 32u;
    if (fixture.bits == 32u && std::strcmp(argv[1], "dop32") != 0)
        return 2;
    fixture.requested.store(fixture.capacity);
    fake_wasapi = &fixture;
    fixture_device = create_fixture_device;
    std::atomic<bool> running{true};
    std::thread consume([&] {
        while (running.load()) {
            fixture.requested.store(fixture.capacity);
            Sleep(2);
        }
    });
    const int result = still_protocol_main(1, argv);
    running.store(false);
    consume.join();
    std::fprintf(stderr, "Transport mock %u-bit container: %u starts, %u stops, %u resets, %zu successful packets\n",
        fixture.bits, fixture.starts, fixture.stops, fixture.resets, fixture.packets.size());
    if (result)
        return result;
    if (fixture.refs != 1 || fixture.packets.empty())
        return 3;
    Bytes wire;
    for (const auto &packet : fixture.packets)
        wire.insert(wire.end(), packet.data.begin(), packet.data.end());
    write_file(fixture.bits == 24 ? "joint-dsf-dop24.raw" : "joint-dff-dop32.raw", wire);
    return 0;
}


