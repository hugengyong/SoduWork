'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { installFaceCanvas } = require('./fixtures/companion-face-canvas.cjs');

const idleInput = { x: 0, y: 0, mouth: 0, dragging: false, sleeping: false, speaking: false };

// Advance host time and model time together without timers, a DOM or a GPU.
async function clock(canSit = true) {
  const { PetMotion } = await import('../components/companion-3d/tianqing/PetMotion.mjs');
  const motion = new PetMotion();
  let tick = 0;
  return {
    setState: state => motion.setState(state),
    tap: (repeat = false) => ({ tap: { start: tick * 1000 / 60, repeat } }),
    advance(frames, input = {}, visit) {
      const signal = { ...idleInput, ...input };
      let pose;
      for (let i = 0; i < frames; i++) {
        pose = motion.update(1 / 60, signal, canSit, ++tick * 1000 / 60);
        visit?.(pose);
      }
      return pose;
    },
  };
}

test('compact animals reuse their meshes and keep finite geometry across pose transitions', async t => {
  installFaceCanvas(t);
  const { loadModel } = await import('../components/companion-3d/scene.mjs');
  for (const id of ['soduwork-signature', 'red-panda', 'basketball-chick', 'office-hamster']) {
    const { Model, canSit } = await loadModel(id);
    const actor = new Model({ compact: true });
    const host = await clock(canSit);
    const buffers = new Map();
    let triangles = 0;
    // Count hidden props too. They should be revealed, never rebuilt on a frame.
    actor.object3D.traverse(mesh => {
      if (!mesh.isMesh) return;
      const geometry = mesh.geometry;
      const { position, normal } = geometry.attributes;
      triangles += (geometry.index?.count ?? position.count) / 3;
      buffers.set(mesh, { geometry, position: position.array, normal: normal.array });
    });
    assert.ok(triangles > 0 && triangles < 30000, id + ' compact triangle budget');
    for (const [state, input] of [
      ['ready', { x: -1, y: 1 }], ['working', {}], ['complete', {}],
      ['resting', {}], ['resting', { sleeping: true }], ['ready', { dragging: true }], ['ready', {}],
    ]) {
      host.setState(state);
      const action = state === 'working' ? 'thinking' : state === 'ready' ? 'listening' : 'idle';
      const label = id + ' ' + state;
      let frame = 0;
      host.advance(60, input, pose => {
        actor.update(1 / 60, { ...pose, state: action });
        actor.object3D.updateMatrixWorld(true);
        let count = 0;
        frame++;
        actor.object3D.traverse(mesh => {
          if (!mesh.isMesh) return;
          count++;
          const original = buffers.get(mesh);
          assert.ok(original && original.geometry === mesh.geometry, label + ' reused geometry');
          assert.ok(mesh.matrixWorld.elements.every(Number.isFinite), label + ' world transform');
          const { position, normal } = mesh.geometry.attributes;
          assert.ok(original.position === position.array && original.normal === normal.array, label + ' reused buffers');
          if (mesh.morphTargetInfluences) assert.ok(mesh.morphTargetInfluences.every(Number.isFinite), label);
          // Inspect the deformed arm buffers at entry, mid-transition and after settling.
          if (frame === 1 || frame === 20 || frame === 60) {
            assert.ok(position.array.every(Number.isFinite) && normal.array.every(Number.isFinite), label + ' vertices');
          }
        });
        assert.equal(count, buffers.size, label + ' mesh count');
      });
    }
  }
});

test('continuous work and active interaction keep full rate after idle throttling', async () => {
  const { frameRate } = await import('../components/companion-3d/scene.mjs');
  assert.equal(frameRate('idle', idleInput, false), 20);
  assert.equal(frameRate('ready', idleInput, false), 30);
  assert.equal(frameRate('resting', idleInput, false), 20);
  assert.equal(frameRate('resting', { sleeping: true }, false), 10);
  assert.equal(frameRate('working', idleInput, false), 60);
  assert.equal(frameRate('complete', idleInput, true), 60);
  assert.equal(frameRate('idle', { dragging: true }, false), 60);
  assert.equal(frameRate('resting', { speaking: true }, false), 60);
  assert.equal(frameRate('resting', { sleeping: true }, true), 60);
});

test('awake rest sits smoothly, stands to interact, and returns to rest without changing task', async () => {
  const host = await clock();
  host.setState('resting');
  const halfway = host.advance(24);
  assert.ok(halfway.sit > 0 && halfway.sit < 1);
  const seated = host.advance(36);
  assert.equal(seated.sit, 1);
  assert.equal(seated.sleep, 0);

  for (const action of [() => host.tap(), () => ({ dragging: true }), () => ({ speaking: true })]) {
    const input = action();
    const rising = host.advance(5, input);
    assert.ok(rising.sit > 0 && rising.sit < 1);
    assert.equal(host.advance(25, input).sit, 0);
    assert.equal(host.advance(90, input.tap ? input : {}).sit, 1);
  }
  host.setState('working');
  assert.equal(host.advance(30).sit, 0);
  const standing = await clock(false);
  standing.setState('resting');
  assert.equal(standing.advance(90).sit, 0);
});

test('each companion looks about three degrees farther up without changing its downward reach', async t => {
  installFaceCanvas(t);
  const { loadModel } = await import('../components/companion-3d/scene.mjs');
  const downwardReach = {
    tianqing: .265, yaochuan: .265, 'silver-boy': .265, 'silver-girl': .265,
    'red-panda': .265, 'basketball-chick': .24, 'office-hamster': .227, 'soduwork-signature': .245,
  };
  for (const [id, down] of Object.entries(downwardReach)) {
    const { Model } = await loadModel(id);
    // Advance a second rig in lockstep to subtract breathing and posture changes.
    const neutral = new Model({ compact: true });
    const tracking = new Model({ compact: true });
    function pitch(lookY, pose = { state: 'listening' }) {
      for (let i = 0; i < 60; i++) {
        neutral.update(1 / 30, pose);
        tracking.update(1 / 30, { ...pose, lookY });
      }
      const head = tracking.head.rotation, baseline = neutral.head.rotation;
      assert.equal(head.y, baseline.y, id + ' yaw');
      assert.equal(head.z, baseline.z, id + ' roll');
      return baseline.x - head.x;
    }
    assert.ok(Math.abs(pitch(-1) + down) < .001, id + ' down');
    assert.ok(Math.abs(pitch(1) - down - .05) < .001, id + ' up');
    assert.ok(Math.abs(pitch(0)) < .001, id + ' neutral');
    assert.ok(Math.abs(pitch(1, { state: 'thinking' })) < .001, id + ' working');
    assert.ok(Math.abs(pitch(1, { sleep: 1, sit: 1 })) < .001, id + ' asleep');
  }
});

test('ready chick and kitten face forward with level heads above their feet, including after gestures', async () => {
  const { loadModel } = await import('../components/companion-3d/scene.mjs');
  const { Vector3 } = await import('../components/companion-3d/vendor/three.module.min.mjs');
  for (const id of ['basketball-chick', 'red-panda']) {
    const { Model } = await loadModel(id);
    for (const compact of [true, false]) {
      const pet = new Model({ compact });
      const ready = { state: 'listening' };
      const feet = pet.rig ? pet.rig.legs.map(l => l.foot) : pet.limbs.map(l => l.leg);
      const onCourt = pet.ball?.position.clone();
      const world = joint => joint.getWorldPosition(new Vector3());
      const verifyStance = () => {
        const [left, right] = feet.map(world);
        if (pet.ball) assert.deepEqual(pet.ball.position, onCourt, 'ready leaves the ball planted by the same foot');
        const center = (left.x + right.x) / 2;
        if (id === 'red-panda') assert.ok(Math.abs(center) < .001, 'kitten is centered in the frame');
        assert.ok(Math.abs(left.y - right.y) < .001, id + ' level feet');
        assert.ok(Math.abs(world(pet.head).x - center) < .005, id + ' head above the stance midpoint');
        // Include the torso transform. Local head angles alone miss a tilted parent.
        const across = new Vector3(1, 0, 0).transformDirection(pet.head.matrixWorld);
        assert.ok(Math.abs(across.y) < .01, id + ' level eye line');
        assert.ok(Math.abs(across.z) < .01, id + ' faces forward');
      };
      for (let i = 0; i < 180; i++) {
        pet.update(1 / 30, ready);
        verifyStance();
      }
      if (pet.rig) {
        const gap = pet.ball.position.x - feet[1].position.x;
        assert.ok(gap > 200 && gap < 280, 'ball sits just outside the shoe');
        assert.ok(pet.rig.arms.every(({ palm }) => palm.position.distanceTo(pet.ball.position) > 200),
          'neither hand holds the ball');
      } else {
        const [a, b] = pet.limbs.map(({ hand }) => world(hand));
        assert.ok(Math.abs(a.y - b.y) < .001 && Math.abs(a.x + b.x) < .001, 'level paws');
        assert.ok(pet.limbs.every(({ hand, arm }) => hand.position.y < arm.position.y &&
          hand.position.z > 200 && Math.abs(hand.position.x) < 100), 'both paws rest against the bib');
      }
      for (const pose of [{ ...ready, tap: 1 }, { state: 'thinking' }, { sit: 1, sleep: 1 }]) {
        for (let i = 0; i < 30; i++) pet.update(1 / 30, pose);
        for (let i = 0; i < 60; i++) pet.update(1 / 30, ready);
        verifyStance();
      }
    }
  }
});

test('Pudding Tabby waves without clipping its cheeks, including while looking around', async () => {
  const { PuddingTabby } = await import('../components/companion-3d/pudding-tabby.mjs');
  const { Vector3 } = await import('../components/companion-3d/vendor/three.module.min.mjs');
  const point = new Vector3();
  for (const compact of [true, false]) {
    const pet = new PuddingTabby({ compact });
    assert.equal(pet.kind, 'red-panda', 'the saved companion ID remains valid');
    assert.ok(pet.ears.every(ear => ear.parent === pet.head));
    assert.equal(pet.tail.parent, pet.body);
    let triangles = 0;
    pet.object3D.traverse(item => {
      if (!item.isMesh) return;
      triangles += item.geometry.index.count / 3;
      assert.ok(item.geometry.attributes.position.array.every(Number.isFinite));
    });
    if (compact) assert.ok(triangles > 0 && triangles < 30000);

    const host = await clock();
    const parts = pet.limbs.flatMap(({ arm, hand }) => [...arm.children, ...hand.children]);
    const advance = (frames, input, state) => host.advance(frames, input, pose => {
      pet.update(1 / 60, { ...pose, state });
      pet.object3D.updateMatrixWorld(true);
      const inverse = pet.head.matrixWorld.clone().invert();
      // Test the entire paw and forearm against the curved cheek profile in
      // head coordinates. A projected 2D bounding box misses clipped fingers.
      for (const mesh of parts) {
        const relative = inverse.clone().multiply(mesh.matrixWorld);
        const vertices = mesh.geometry.attributes.position;
        for (let i = 0; i < vertices.count; i++) {
          point.fromBufferAttribute(vertices, i).applyMatrix4(relative);
          if (point.y < -229 || Math.abs(point.x) > 316) continue;
          const v = point.y / 229;
          const width = 301 * (1 - .113*v + .032*v*v + .012*v**4);
          const d = (point.x/width)**2 + v*v + (point.z/246)**2;
          assert.ok(d > 1, 'a waving paw or forearm entered the head');
        }
      }
    });
    host.setState('ready');
    advance(120, {}, 'listening');
    advance(65, host.tap(), 'listening');
    advance(95, host.tap(true), 'listening');
    for (const x of [-1, 1]) {
      const input = { x, y: x * -.8 };
      host.setState('complete');
      advance(50, input, 'idle');
      assert.ok(pet.limbs.every(({ hand }) => hand.position.y > 490));
      advance(100, input, 'idle');
      host.setState('ready');
      advance(90, input, 'listening');
    }
    advance(90, { dragging: true }, 'idle');
    host.setState('working');
    advance(120, {}, 'thinking');
  }
});

test('Pudding Tabby alternates both paws on its keyboard and faces the screen', async () => {
  const { PuddingTabby } = await import('../components/companion-3d/pudding-tabby.mjs');
  const { Vector3 } = await import('../components/companion-3d/vendor/three.module.min.mjs');
  for (const compact of [true, false]) {
    const pet = new PuddingTabby({ compact });
    const type = () => pet.update(1 / 60, { state: 'thinking' });
    for (let i = 0; i < 60; i++) type();
    assert.ok(pet.desk.visible && pet.head.rotation.x > .2);
    assert.ok(pet.lid.worldToLocal(pet.head.getWorldPosition(new Vector3())).z < 0);
    const contacts = [0, 0];
    const point = new Vector3();
    for (let i = 0; i < 90; i++) {
      type();
      pet.desk.updateWorldMatrix(true, false);
      const heights = pet.limbs.map(({ hand }) => {
        const mesh = hand.children[0];
        mesh.updateWorldMatrix(true, false);
        const relative = pet.desk.matrixWorld.clone().invert().multiply(mesh.matrixWorld);
        const vertices = mesh.geometry.attributes.position;
        let bottom = Infinity;
        for (let j = 0; j < vertices.count; j++) {
          point.fromBufferAttribute(vertices, j).applyMatrix4(relative);
          bottom = Math.min(bottom, point.y);
        }
        return bottom;
      });
      // The key tops are at desk-local y=18. Contact must not cross the deck.
      for (const side of [0, 1]) {
        assert.ok(heights[side] >= 17);
        if (heights[side] < 21) {
          assert.ok(heights[1-side] > 76);
          contacts[side]++;
        }
      }
    }
    assert.ok(contacts.every(count => count >= 3));
    for (let i = 0; i < 30; i++) pet.update(1 / 30, { state: 'listening' });
    assert.equal(pet.desk.visible, false);
  }
});

test('the seated kitten brings paws between its feet and lies on both paws to sleep', async () => {
  const { PuddingTabby } = await import('../components/companion-3d/pudding-tabby.mjs');
  const { Vector3 } = await import('../components/companion-3d/vendor/three.module.min.mjs');
  for (const compact of [true, false]) {
    const pet = new PuddingTabby({ compact });
    const host = await clock();
    const local = (joint, y = 0) => pet.body.worldToLocal(joint.localToWorld(new Vector3(0, y, 0)));
    const advance = sleeping => host.advance(90, { sleeping }, pose => pet.update(1 / 60, pose));
    host.setState('resting');
    advance(false);
    const seated = local(pet.head);
    for (const { leg, hand } of pet.limbs) {
      assert.ok(Math.abs(local(hand).x) < Math.abs(local(leg).x) && local(hand).z > local(leg).z);
    }
    advance(true);
    const asleep = local(pet.head);
    assert.ok(seated.y - asleep.y > 200 && asleep.z - seated.z > 120);
    for (const { hand, side } of pet.limbs) {
      const paw = local(hand);
      assert.ok(side * paw.x > 125 && paw.z > asleep.z);
      assert.ok(Math.abs(paw.y - (asleep.y - 229)) < 24, 'chin rests at paw height');
    }
    assert.ok(pet.curl[1] > .99 && pet.lids.visible && !pet.desk.visible, 'tail curls as the eyes close');
    advance(false);
    assert.ok(local(pet.head).distanceTo(seated) < 12, 'wake back to seated rest');
  }
});

test('ready chick looks around without lifting the ball or clipping a sleeve or shoe', async () => {
  const { BasketballChick } = await import('../components/companion-3d/basketball-chick.mjs');
  const { Vector3 } = await import('../components/companion-3d/vendor/three.module.min.mjs');
  for (const compact of [true, false]) {
    const bird = new BasketballChick({ compact });
    const start = bird.ball.position.clone();
    const point = new Vector3();
    const limbs = bird.rig.arms.flatMap(({ upper, lower, palm }) => [upper, lower, palm]);
    const feet = bird.rig.legs.map(({ foot }) => foot);
    // Use the actual vertices, including seams, fingers and the soles.
    function minimum(nodes, project) {
      let value = Infinity;
      for (const node of nodes) for (const mesh of node.children) {
        for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
          mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld);
          value = Math.min(value, project(point));
        }
      }
      return value;
    }
    for (const sign of [-1, 1]) {
      for (let i = 0; i < 42; i++) {
        bird.update(1 / 30, { state: 'listening', lookX: sign, lookY: sign });
        assert.deepEqual(bird.ball.position, start);
      }
      assert.ok(sign * bird.head.rotation.y > .37 && sign * bird.head.rotation.x < -.21);
      bird.object3D.updateMatrixWorld(true);
      const center = bird.ball.getWorldPosition(new Vector3());
      const bottom = minimum([bird.ball], p => p.y);
      assert.ok(Math.abs(bottom - minimum(feet, p => p.y)) < .015, 'ball and soles meet the court');
      const radius = -minimum([bird.ball], p => -p.distanceTo(center));
      assert.ok(minimum([...limbs, ...feet], p => p.distanceTo(center)) > radius, 'no clipping');
    }
  }
});

async function player(compact) {
  const { loadModel } = await import('../components/companion-3d/scene.mjs');
  const { Model, canSit } = await loadModel('basketball-chick');
  const bird = new Model({ compact });
  const host = await clock(canSit);
  const ball = bird.ball.position;
  const start = ball.clone();
  const previous = ball.clone();
  return {
    host, ball, start,
    advance(frames, input = {}, state = 'idle') {
      let peak = ball.y;
      host.advance(frames, input, pose => {
        bird.update(1 / 60, { ...pose, state });
        assert.ok(ball.y >= start.y, 'ball stays above the court');
        assert.ok(ball.distanceTo(previous) < 60, 'no jump between consecutive 60 Hz frames');
        for (const arm of bird.rig.arms) {
          assert.ok(arm.palm.position.distanceTo(ball) >= 171, 'the palm stays outside the ball');
        }
        previous.copy(ball);
        peak = Math.max(peak, ball.y);
      });
      return peak;
    },
  };
}

test('completing work mid-dribble throws once and returns the ball to the original side', async () => {
  for (const compact of [true, false]) {
    const { host, advance, ball, start } = await player(compact);
    host.setState('working');
    const peak = advance(90, {}, 'thinking');
    assert.ok(peak > start.y + 100 && ball.x < 0 && ball.y > start.y);
    host.setState('complete');
    assert.ok(advance(60) > peak + 300, 'the completion gesture launches a jump shot');
    advance(24);
    assert.equal(advance(60), start.y, 'the victory gesture does not launch a second shot');
    host.setState('idle');
    advance(60);
    assert.deepEqual(ball, start);
  }
});

test('dragging during a repeat-tap shot cancels the celebration without replaying the first bounce', async () => {
  for (const compact of [true, false]) {
    const { host, advance, ball, start } = await player(compact);
    const bounce = advance(15, host.tap());
    assert.ok(bounce > start.y + 50);
    assert.ok(advance(29, host.tap(true)) > bounce + 300);
    advance(45, { dragging: true });
    assert.deepEqual(ball, start);
    assert.equal(advance(90), start.y, 'release does not resume the interrupted dribble');
    assert.deepEqual(ball, start);
  }
});

test('office animals settle onto their haunches, with a separate dozing posture', async t => {
  installFaceCanvas(t);
  const { loadModel } = await import('../components/companion-3d/scene.mjs');
  for (const id of ['soduwork-signature', 'office-hamster']) {
    const { Model } = await loadModel(id);
    for (const compact of [true, false]) {
      const pet = new Model({ compact });
      const [left, right] = pet.limbs;
      const host = await clock();
      const advance = (frames, input) => host.advance(frames, input, pose => pet.update(1 / 60, pose));
      advance(30);
      const standing = pet.head.getWorldPosition(pet.head.position.clone());
      host.setState('resting');
      advance(65);
      const sitting = pet.head.getWorldPosition(pet.head.position.clone());
      assert.ok(standing.y - sitting.y > .19, id + ' lowers the centre of gravity');
      for (const { leg } of pet.limbs) {
        assert.ok(leg.rotation.x > -.6 && leg.position.z > 110, id + ' brings paws forward without upturned soles');
      }
      if (id === 'office-hamster') {
        assert.ok(left.hand.position.y > 475 && right.hand.position.y < 190, 'one paw supports the cheek');
        assert.ok(left.hip.visible && right.hip.visible);
      } else {
        assert.ok(left.hand.position.distanceTo(right.hand.position) < 115, 'otter folds paws on belly');
        assert.ok(pet.tail.rotation.z > .6, 'tail settles to the side');
      }
      const pitch = pet.head.rotation.x;
      advance(90, { sleeping: true });
      assert.ok(pet.head.rotation.x > pitch + .2, id + ' nods off');
      assert.ok(left.hand.position.y < 265 && right.hand.position.y < 250, id + ' relaxes both paws');
      host.setState('ready');
      advance(60);
      assert.ok(Math.abs(pet.head.getWorldPosition(standing.clone()).y - standing.y) < .04, id + ' stands up');
    }
  }
});

test('hamster alternates paws over the keyboard and reaches the keys on both detail levels', async t => {
  installFaceCanvas(t);
  const { Hamster } = await import('../components/companion-3d/office-pets.mjs');
  const { Vector3 } = await import('../components/companion-3d/vendor/three.module.min.mjs');
  for (const compact of [true, false]) {
    const pet = new Hamster({ compact });
    const work = { state: 'thinking' };
    for (let i = 0; i < 90; i++) pet.update(1 / 60, work);
    const contacts = [0, 0];
    for (let i = 0; i < 90; i++) {
      pet.update(1 / 60, work);
      const tips = pet.limbs.map(({ hand }) => pet.desk.worldToLocal(hand.localToWorld(new Vector3(0, -51, 8))));
      for (const [i, tip] of tips.entries()) {
        assert.ok(Math.abs(tip.x) < 200 && Math.abs(tip.z + 10) < 75, 'paw stays over the keyboard');
        assert.ok(tip.y > 24, 'no penetration through keycaps');
        if (tip.y < 28) {
          contacts[i]++;
          assert.ok(tips[1-i].y > 60, 'other paw off the keys');
        }
      }
    }
    assert.ok(contacts.every(n => n >= 3));
  }
});

test('hamster blinks on a cached face texture and keeps its sleeves joined at the wrist', async t => {
  installFaceCanvas(t);
  const { Hamster } = await import('../components/companion-3d/office-pets.mjs');
  const { Vector3 } = await import('../components/companion-3d/vendor/three.module.min.mjs');
  for (const compact of [false, true]) {
    const animal = new Hamster({ compact });
    const face = animal.head.getObjectByName('hamster-cheeks');
    const { map } = face.material;
    assert.equal(map.image.width, compact ? 256 : 768);
    assert.equal(map.generateMipmaps, true);
    const initial = map.version;
    animal.update(0, {});
    assert.equal(map.version, initial);
    animal.update(.04, { lookX: 1, lookY: -1 });
    assert.ok(map.version > initial);
    const last = map.version;
    animal.update(.04, { lookX: 1, lookY: -1, sleep: .5 });
    assert.ok(map.version > last);
    // The final ring closes inside the palm, including the long reach up
    // to a cheek and down to the opposite edge of the keyboard.
    for (const pose of [{ sit: 1 }, { sit: 1, sleep: 1 }, { state: 'thinking' }, { wave: 1 }, { lift: 1 }]) {
      for (let frame = 0; frame < 60; frame++) {
        animal.update(1 / 60, pose);
        for (const { arm, hand } of animal.limbs) {
          const attr = arm.geometry.attributes.position;
          const end = new Vector3().fromBufferAttribute(attr, attr.count - 1);
          assert.ok(end.distanceTo(hand.position) < 36, 'cuff touches the palm');
        }
      }
    }
  }
});

test('otter holds the stylus over the writing side and lifts it between strokes', async () => {
  const { Otter } = await import('../components/companion-3d/otter.mjs');
  const { Vector3 } = await import('../components/companion-3d/vendor/three.module.min.mjs');
  for (const compact of [false, true]) {
    const animal = new Otter({ compact });
    const { desk, stylus, limbs } = animal;
    const work = { state: 'thinking' };
    for (let i = 0; i < 90; i++) animal.update(1 / 60, work);
    let contact = 0, lifted = 0;
    for (let i = 0; i < 120; i++) {
      animal.update(1 / 60, work);
      const tip = desk.worldToLocal(stylus.getWorldPosition(new Vector3()));
      const grip = stylus.worldToLocal(limbs[0].hand.getWorldPosition(new Vector3()));
      assert.ok(Math.abs(tip.x) < 180 && Math.abs(tip.y) < 110 && tip.z <= -19.99);
      assert.ok(Math.hypot(grip.x, grip.z) < .1 && grip.y > 90 && grip.y < 130);
      if (tip.z > -21) contact++;
      if (tip.z < -32) lifted++;
    }
    assert.ok(contact > 50 && lifted > 5);
  }
});
