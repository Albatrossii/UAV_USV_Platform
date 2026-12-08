"""Demo pacing changes wall-clock cadence, never the model input or physics step."""
from types import SimpleNamespace
import pytest
from runner import simulation_playback_rate, simulation_frame_interval, next_runtime_frame, update_simulation_playback


@pytest.mark.parametrize('rate', [1, 2, 4, 8, 16, 32])
def test_isolated_demo_cadence(rate):
    config = {'standaloneVirtualSimulation': True, 'simulationPlaybackRate': rate}
    assert simulation_frame_interval(10, config) == pytest.approx(.1 / rate)


@pytest.mark.parametrize('invalid', [0, -1, 3, 100, True, '2', None, float('nan')])
def test_unsupported_rates_are_rejected(invalid):
    with pytest.raises(ValueError):
        simulation_playback_rate({'standaloneVirtualSimulation': True, 'simulationPlaybackRate': invalid})


def test_non_demo_execution_cannot_be_accelerated():
    assert simulation_frame_interval(10, {'simulationPlaybackRate': 8}) == .1
    assert simulation_frame_interval(10, {'standaloneVirtualSimulation': 'true', 'simulationPlaybackRate': 4}) == .1
    assert simulation_playback_rate({}) == 1


def test_live_update_preserves_configuration_and_rejects_invalid_rates():
    config = {'standaloneVirtualSimulation': True, 'simulationPlaybackRate': 2, 'seed': 42}
    update_simulation_playback(config, {'rate': 32})
    assert config == {'standaloneVirtualSimulation': True, 'simulationPlaybackRate': 32, 'seed': 42}
    with pytest.raises(ValueError):
        update_simulation_playback(config, {'rate': True})
    assert config['simulationPlaybackRate'] == 32
    with pytest.raises(ValueError):
        update_simulation_playback({}, {'rate': 8})


def test_one_authoritative_step_is_published_without_rewriting_positions_or_probabilities():
    raw = {'sequence': 8, 'agents': [], 'targets': [{'code': 'THREAT-001', 'x': 12, 'y': 25}],
           'metrics': {'enemyIntent': {'confidence': .49, 'observedFrames': 32}}}
    calls = []
    def step():
        calls.append(True)
        return SimpleNamespace(to_dict=lambda: raw)
    published = next_runtime_frame(SimpleNamespace(step=step), {'standaloneVirtualSimulation': True, 'simulationPlaybackRate': 8})
    assert len(calls) == 1
    assert published['targets'][0]['x'] == 12
    assert published['metrics']['enemyIntent'] == {'confidence': .49, 'observedFrames': 32}
    assert published['metrics']['simulationPlaybackRate'] == 8
